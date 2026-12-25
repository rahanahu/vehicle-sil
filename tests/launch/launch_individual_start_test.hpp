// SPDX-License-Identifier: MIT
//
// Real-child integration tests for single-participant initial Runs (vehicle_sil::launch::detail::
// run_initial_individual_peer), covering standalone portless peers, registered standby rows,
// vehicle-present unregistered bus selection and pre-spawn revalidation, initial inputs and setter
// failures, pre-startup exits/stops and zero-time scenario holds, post-startup optional abnormal
// exits, and individual/global stop reaping with ordinary stdin pipe preservation.
#pragma once

#include <filesystem>

namespace vehicle_sil::launch::test_individual_start {

void individual_initial_start_standalone_and_registered_standby(const std::filesystem::path& ecu,
                                                                const std::filesystem::path& helper,
                                                                const std::filesystem::path& dir);

void individual_initial_start_unregistered_bus_revalidation_and_inputs(const std::filesystem::path& ecu,
                                                                       const std::filesystem::path& helper,
                                                                       const std::filesystem::path& dir);

void individual_initial_start_pre_commit_exits_stop_and_zero_hold(const std::filesystem::path& ecu,
                                                                  const std::filesystem::path& helper,
                                                                  const std::filesystem::path& dir);

void individual_initial_start_post_running_optional_and_scenario_exits(const std::filesystem::path& ecu,
                                                                       const std::filesystem::path& helper,
                                                                       const std::filesystem::path& dir);

void individual_initial_start_stop_reaping_and_ordinary_stdin(const std::filesystem::path& ecu,
                                                              const std::filesystem::path& helper,
                                                              const std::filesystem::path& dir);

} // namespace vehicle_sil::launch::test_individual_start
