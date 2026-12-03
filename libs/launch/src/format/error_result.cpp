// SPDX-License-Identifier: MIT
//
// The results of a command that did not get to run (error_result.hpp). Pure
// functions.
#include "vehicle_sil/launch/error_result.hpp"

#include "check_format.hpp"

#include "vehicle_sil/json/json_writer.hpp"
#include "vehicle_sil/launch/connections.hpp"
#include "vehicle_sil/launch/test.hpp"

#include <utility>

namespace vehicle_sil::launch {

namespace {

config::Finding internal_finding(const std::string &message) {
  return config::Finding{config::Severity::Error, "internal", message, 0, "", ""};
}

std::string format_monitor_error_json(std::string_view result,
                                      const std::string &file,
                                      const std::vector<config::Finding> &findings) {
  json::JsonWriter w;
  w.begin_object();
  w.string("vehicle_sil", version());
  w.string("result", result);
  detail::write_findings_json(w, file, findings);
  w.end_object();
  std::string out = w.take();
  out += '\n';
  return out;
}

} // namespace

RunReport usage_run_report(const std::string &file,
                           const std::vector<config::Finding> &errors,
                           const std::vector<std::string> &variants) {
  RunReport report;
  report.check.file = file;
  report.check.usage = true;
  report.check.variants = variants;
  report.check.findings = errors;
  report.check.hot_eligibility = evaluate_hot_eligibility(report.check);
  report.usage = true;
  return report;
}

std::string format_usage_json(CommandKind command, const std::string &file,
                              const std::vector<config::Finding> &errors,
                              const std::vector<std::string> &variants) {
  switch (command) {
  case CommandKind::Connections: {
    ConnectionsReport report;
    report.file = file;
    report.usage = true;
    report.findings = errors;
    return format_connections_json(report);
  }
  case CommandKind::Test: {
    TestReport report;
    report.file = file;
    report.usage = true;
    report.findings = errors;
    return format_test_json(report);
  }
  case CommandKind::Run:
    return format_run_json(usage_run_report(file, errors, variants));
  case CommandKind::Monitor:
    return format_monitor_error_json("usage", file, errors);
  case CommandKind::Check:
    break;
  }
  Checked check;
  check.file = file;
  check.usage = true;
  check.variants = variants;
  check.findings = errors;
  check.hot_eligibility = evaluate_hot_eligibility(check);
  return format_json(check);
}

RunReport internal_error_run_report(const std::string &message) {
  RunReport report;
  report.findings.push_back(internal_finding(message));
  return report;
}

std::string format_internal_error_json(CommandKind command,
                                       const std::string &file,
                                       const std::string &message) {
  switch (command) {
  case CommandKind::Connections: {
    ConnectionsReport report;
    report.file = file;
    report.findings.push_back(internal_finding(message));
    return format_connections_json(report);
  }
  case CommandKind::Test: {
    TestReport report;
    report.unreadable = true;
    report.findings.push_back(internal_finding(message));
    return format_test_json(report);
  }
  case CommandKind::Run: {
    // The run's own findings: where a reader of the run's JSON looks first.
    RunReport report;
    report.check.file = file;
    report.findings.push_back(internal_finding(message));
    return format_run_json(report);
  }
  case CommandKind::Monitor:
    return format_monitor_error_json("setup_failed", file, {internal_finding(message)});
  case CommandKind::Check:
    break;
  }
  Checked check;
  check.file = file;
  check.findings.push_back(internal_finding(message));
  return format_json(check);
}

} // namespace vehicle_sil::launch
