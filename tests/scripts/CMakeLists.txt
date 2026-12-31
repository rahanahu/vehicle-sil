# The scripts of scripts/ that have tests of their own (the others: scripts/verify-python.py runs
# their --help). scripts/run-gui.py: what it says for each thing that is missing, and which
# launcher it takes. scripts/job_summary.py: what the scripts append to GitHub Actions' job summary.
# scripts/check-docs.py: the pairs of an English page and its Japanese page. scripts/verify.py: the
# lines of a failing test's output that its summary shows. scripts/verify-web.py: the Playwright JUnit
# XML summary (--summarize-junit). scripts/verify_common.py: shared helpers for verify*.py.
# scripts/hotspots.py: the signals and the
# classification of other work (it makes git repositories and work trees; not run on Windows).
# .github/workflows/ci.yml: the job `all checks` waits for every other job (Ubuntu bash `changes` job; not run on Windows).
# scripts/check-commits.py: the titles and files that CI checks of a pull request (--message, --changed).
# scripts/trace-report.py: the critical path, the hold and the round trips of made-up traces, and its exit codes.
# scripts/package.py: MSYS2 license staging and Windows --build-only export.
if(VEHICLE_SIL_J1939_CODEGEN_PYTHON)
  _vehicle_sil_scaled_ctest_timeout(_scripts_timeout 120)
  add_test(NAME scripts.run_gui
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_run_gui.py)
  set_tests_properties(scripts.run_gui PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.doctor
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_doctor.py)
  set_tests_properties(scripts.doctor PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.job_summary
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_job_summary.py)
  set_tests_properties(scripts.job_summary PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.check_docs
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_check_docs.py)
  set_tests_properties(scripts.check_docs PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.check_commits
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_check_commits.py)
  set_tests_properties(scripts.check_commits PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.check_repo_rules
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_check_repo_rules.py)
  set_tests_properties(scripts.check_repo_rules PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.ci_cache_policy
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B -S ${CMAKE_CURRENT_SOURCE_DIR}/test_ci_cache_policy.py)
  set_tests_properties(scripts.ci_cache_policy PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.verify
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_verify.py)
  set_tests_properties(scripts.verify PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.verify_web
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_verify_web.py)
  set_tests_properties(scripts.verify_web PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.verify_common
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_verify_common.py)
  set_tests_properties(scripts.verify_common PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.trace_report
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_trace_report.py)
  set_tests_properties(scripts.trace_report PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.package
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_package.py)
  set_tests_properties(scripts.package PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.benchmark_vtime
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_benchmark_vtime.py)
  set_tests_properties(scripts.benchmark_vtime PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  add_test(NAME scripts.ci_ccache_oci
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B -S ${CMAKE_CURRENT_SOURCE_DIR}/test_ci_ccache_oci.py)
  set_tests_properties(scripts.ci_ccache_oci PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})

  add_test(NAME scripts.ci_msys2
           COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B -S ${CMAKE_CURRENT_SOURCE_DIR}/test_ci_msys2.py)
  set_tests_properties(scripts.ci_msys2 PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  if(NOT WIN32)
    add_test(NAME scripts.ci_workflow
             COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_ci_workflow.py)
    set_tests_properties(scripts.ci_workflow PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
    add_test(NAME scripts.hotspots
             COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_hotspots.py)
    set_tests_properties(scripts.hotspots PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
    add_test(NAME scripts.watch_prs
             COMMAND ${VEHICLE_SIL_J1939_CODEGEN_PYTHON} -B ${CMAKE_CURRENT_SOURCE_DIR}/test_watch_prs.py)
    set_tests_properties(scripts.watch_prs PROPERTIES LABELS unit TIMEOUT ${_scripts_timeout})
  endif()
endif()
