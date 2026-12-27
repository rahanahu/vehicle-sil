// SPDX-License-Identifier: MIT
//
// What an ECU executable made with ecu_main() (vehicle_sil/simulation/ecu_main.hpp) and the
// launcher that starts it (vehicle_sil_launch) agree on: the arguments the launcher gives, the
// longest duration in milliseconds, the exit codes. Both build against this header (no SIL Kit).
// The meaning of each: docs/ecu-executable.md.
#pragma once

#include <cstdint>
#include <string_view>

namespace vehicle_sil::ecu_executable {

/// The longest duration in milliseconds (about 31 years): the largest --run-for-ms and
/// --start-timeout-ms of an ECU executable, and every duration of the launcher's configuration.
inline constexpr std::int64_t kMaxMillis = 1'000'000'000'000;

/// The arguments that the launcher gives an ECU executable itself, or that would clash with them;
/// a command of the configuration must not have them. An ECU executable takes each of them.
inline constexpr std::string_view kLauncherArguments[] = {"--describe",
                                                          "--name",
                                                          "--registry-uri",
                                                          "--local",
                                                          "--run-for-ms",
                                                          "--start-timeout-ms",
                                                          "--map-network",
                                                          "--j1939-node",
                                                          "--sample-every-step",
                                                          "--autonomous-batch-start",
                                                          "--autonomous-late-join",
                                                          "--initial-inputs",
                                                          "--help",
                                                          "-h"};

/// The argument that renames the networks of an ECU executable for one run (with --registry-uri,
/// any number of times): `--map-network <simulation's name>=<executable's name>`, split at the
/// first '='. The network that the executable's code names <executable's name> is the SIL Kit
/// network <simulation's name>. An executable that takes it says so in its --describe:
/// kFeatureMapNetwork in "features".
inline constexpr std::string_view kMapNetworkArgument = "--map-network";
inline constexpr std::string_view kFeatureMapNetwork = "map-network";

/// The argument that gives a J1939 node of an ECU executable other values than its code for one
/// run (with --registry-uri, any number of times): `--j1939-node <simulation's network
/// name>=<setting>:<value>[,...]`, split at the first '='; the settings are from, address,
/// identity_number, function_instance and ecu_instance (vehicle_sil/ecu/j1939_node_argument.hpp
/// writes and reads the value). An executable that takes it says so in its --describe:
/// kFeatureJ1939Node in "features".
inline constexpr std::string_view kJ1939NodeArgument = "--j1939-node";
inline constexpr std::string_view kFeatureJ1939Node = "j1939-node";

/// The argument that makes an ECU executable sample its variables in every step of the ECU for
/// one run (with --registry-uri; no value), whatever its code says (AgentOptions::sample_period):
/// the launcher gives it to the ECUs whose values a scenario reads, so that a condition sees every
/// step. An executable that takes it says so in its --describe: kFeatureSampleEveryStep in
/// "features".
inline constexpr std::string_view kSampleEveryStepArgument = "--sample-every-step";
inline constexpr std::string_view kFeatureSampleEveryStep = "sample-every-step";

/// The argument that makes a managed standard virtual-time ECU executable join as an Autonomous
/// participant holding its initial CommunicationReady until SimulationController reaches
/// ReadyToRun or Running (with --registry-uri; no value). Default without it: Coordinated.
/// An executable that takes it says so in its --describe: kFeatureAutonomousBatchStart in "features".
inline constexpr std::string_view kAutonomousBatchStartArgument = "--autonomous-batch-start";
inline constexpr std::string_view kFeatureAutonomousBatchStart = "autonomous-batch-start";

/// The argument that makes a managed standard virtual-time ECU executable join an already-running
/// simulation as an Autonomous participant without the t = 0 batch-start hold, after confirming
/// that SimulationController is Running and connected (with --registry-uri; no value, mutually
/// exclusive with --autonomous-batch-start). An executable that takes it says so in its
/// --describe: kFeatureAutonomousLateJoin in "features".
inline constexpr std::string_view kAutonomousLateJoinArgument = "--autonomous-late-join";
inline constexpr std::string_view kFeatureAutonomousLateJoin = "autonomous-late-join";

/// The argument that gives an ECU executable a binary control::wire CommandMessage file whose
/// writes are applied once during setup before the standard AgentTransport is attached and before
/// the first step (with --registry-uri and standard control enabled). An executable that takes it
/// says so in its --describe only when `control` is offered: kFeatureInitialInputs in "features".
inline constexpr std::string_view kInitialInputsArgument = "--initial-inputs";
inline constexpr std::string_view kFeatureInitialInputs = "initial-inputs";

/// An executable whose --describe writes "reports_availability": true on variables that report
/// their availability (VariableOptions::availability) says so in "features":
/// kFeatureDescribeAvailability.
inline constexpr std::string_view kFeatureDescribeAvailability = "describe-availability";

/// An executable whose example explicitly opts in (EcuMainOptions::vector_xl_direct) says so in
/// "features" of --describe: kFeatureVectorXlDirect. It declares the paired direct Vector XL
/// executable contract only (not Vector XL DLL or hardware availability), and is never set
/// automatically on general ECUs.
inline constexpr std::string_view kFeatureVectorXlDirect = "vector-xl-direct";

/// The exit codes of an ECU executable (the same as those of the other tools of vehicle-sil).
inline constexpr int kExitOk = 0;
inline constexpr int kExitFailed = 1;      ///< the ECU failed in the run
inline constexpr int kExitSetupFailed = 3; ///< the set-up failed (the ECU's, joining, the start)
inline constexpr int kExitUsage = 4;       ///< a bad command line
/// Interrupted by a signal (SIGINT, SIGTERM; Windows Ctrl+C, Ctrl+Break): 128 + SIGINT, as shells
/// report a program that Ctrl+C ended.
inline constexpr int kExitInterrupted = 130;

} // namespace vehicle_sil::ecu_executable
