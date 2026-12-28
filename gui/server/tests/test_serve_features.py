"""The process receiving run must support any additions to its command or request file."""

import asyncio
from dataclasses import replace
import json
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from vehicle_sil_control.protocol import MAX_COMMAND_LINE, serve_run_command
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.runtime import HotDecision, RunSpec, ServeRuntime
from vehicle_sil_gui.runtime_handle import _Resident, handle_resident_stdout_line


def child(*, once=False, **hello):
    proc = Mock(returncode=None)
    proc.stdin.is_closing.return_value = False
    resident = _Resident("sim.yaml", proc, None, None if once else "token", once=once)
    event = {"event": "hello", "vehicle_sil_events": 4, "launcher": "child", **hello}
    handle_resident_stdout_line(resident, json.dumps(event))
    handle_resident_stdout_line(resident, json.dumps({
        "event": "status", "instance": "child", "status_rev": 1, "launcher_state": "ready",
    }))

    def started(data):
        handle_resident_stdout_line(resident, json.dumps({
            "event": "run_start", "id": json.loads(data)["id"], "run": "child-run",
        }))

    proc.stdin.write.side_effect = started
    return resident


def runtime_for(resident, once_child=None):
    launcher = Launcher(Path("unused"), version={"features": ["gui-operator-v1", "expect-xl-v1"]})
    runtime = ServeRuntime(launcher, cwd=Path("."))
    runtime._ensure_resident = AsyncMock(return_value=resident)
    runtime._spawn_process = AsyncMock(return_value=once_child)
    runtime._close_resident_shielded = AsyncMock()
    return runtime


SPEC = RunSpec("sim.yaml", Path("request.json"), credentials=Path("credentials"), hot_decision=HotDecision(True))


@pytest.mark.parametrize("once", [False, True])
@pytest.mark.parametrize("features", [[], ["expect-xl-v1"], ["gui-operator-v1"], ["gui-operator-v1", "expect-xl-v1"]])
@pytest.mark.parametrize("full_line", [False, True])
def test_run_features_belong_to_the_receiving_child(once, features, full_line):
    resident = child(once=once, features=features)
    runtime = runtime_for(resident, resident)
    spec = replace(SPEC, hot_decision=HotDecision(not once))
    if full_line:
        # Use an escaped non-ASCII path so the limit must be checked on wire bytes.
        name = "車" * 10_000
        padding = MAX_COMMAND_LINE - len(serve_run_command(name, command_id=1).removesuffix(b"\n"))
        spec = replace(spec, request=Path(name + "x" * padding))
    if "expect-xl-v1" not in features:
        with pytest.raises(Refused) as exc:
            asyncio.run(runtime.start_run(replace(spec, requires_expect_xl=True)))
        assert exc.value.status == 409 and exc.value.detail["mutated"] is False
        resident.proc.stdin.write.assert_not_called()
        assert resident.pending_run is None
        if not once:
            runtime._spawn_process.assert_not_called()
    else:
        spec = replace(spec, requires_expect_xl=True)
    assert asyncio.run(runtime.start_run(spec)).run_id == "child-run"
    expected = serve_run_command(spec.request, command_id=1)
    if full_line:
        assert len(expected) == MAX_COMMAND_LINE + 1  # includes LF
    elif "gui-operator-v1" in features:
        expected = expected[:-2] + b',"gui_operator":"vehicle-sil-gui"}\n'
    resident.proc.stdin.write.assert_called_once_with(expected)

    if full_line and not once:
        handle_resident_stdout_line(resident, json.dumps({"event": "result", "run": "child-run"}))
        asyncio.run(runtime.start_run(replace(spec, request=SPEC.request)))
        assert resident.proc.stdin.write.call_count == 2
        next_run = json.loads(resident.proc.stdin.write.call_args.args[0])
        assert next_run["id"] == 2 and next_run["request"] == str(SPEC.request)
        assert ("gui_operator" in next_run) == ("gui-operator-v1" in features)
        runtime._spawn_process.assert_not_called()


@pytest.mark.parametrize("change", [
    {"features": "gui-operator-v1"}, {"features": ["gui-operator-v1", 1]},
    {"vehicle_sil_events": 4.0}, {"vehicle_sil_events": 3}, {"launcher": ""}, {"launcher": "different"},
    {"run": "other"},
])
def test_bad_hello_cannot_be_replaced_or_grant_features(change):
    resident = child(**{"features": ["gui-operator-v1", "expect-xl-v1"], **change})
    handle_resident_stdout_line(resident, json.dumps({
        "event": "hello", "vehicle_sil_events": 4, "launcher": "child", "features": ["gui-operator-v1"],
    }))
    runtime = runtime_for(resident)
    with pytest.raises(Refused) as exc:
        asyncio.run(runtime.start_run(replace(SPEC, requires_expect_xl=True)))
    assert exc.value.detail["mutated"] is False
    asyncio.run(runtime.start_run(SPEC))
    resident.proc.stdin.write.assert_called_once_with(serve_run_command(SPEC.request, command_id=1))


def test_recheck_features_after_proven_unsent_only():
    old = child(features=["gui-operator-v1", "expect-xl-v1"])
    old.proc.stdin.is_closing.return_value = True
    replacement = child(once=True)
    runtime = runtime_for(old, replacement)
    with pytest.raises(Refused) as exc:
        asyncio.run(runtime.start_run(replace(SPEC, requires_expect_xl=True)))
    assert exc.value.detail["mutated"] is False
    old.proc.stdin.write.assert_not_called()
    replacement.proc.stdin.write.assert_not_called()
    runtime._spawn_process.assert_awaited_once()

    old.proc.stdin.is_closing.return_value = False
    old.proc.stdin.write.side_effect = BrokenPipeError()
    with pytest.raises(Refused) as exc:
        asyncio.run(runtime.start_run(SPEC))
    assert exc.value.detail["mutated"] is True
    old.proc.stdin.write.assert_called_once()
    runtime._spawn_process.assert_awaited_once()


def test_individual_start_keeps_initial_inputs_with_gui_designation_and_never_falls_back():
    resident = child(features=["gui-operator-v1"])
    runtime = runtime_for(resident)
    spec = replace(SPEC, peer="Engine", initial_inputs={"rpm": 17})
    asyncio.run(runtime.start_run(spec))
    cmd = json.loads(resident.proc.stdin.write.call_args.args[0])
    assert cmd["gui_operator"] == "vehicle-sil-gui"
    assert cmd["peer"] == "Engine" and cmd["initial_inputs"] == {"rpm": 17}

    unavailable = child(features=["gui-operator-v1"])
    unavailable.proc.stdin.is_closing.return_value = True
    runtime = runtime_for(unavailable, child(once=True))
    with pytest.raises(Refused) as exc:
        asyncio.run(runtime.start_run(spec))
    assert exc.value.detail["mutated"] is False
    assert exc.value.detail["reason"] == "single-run-unsupported"
    unavailable.proc.stdin.write.assert_not_called()
    runtime._spawn_process.assert_not_called()
