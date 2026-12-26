"""The example clients of the GUI server's interface, run with Node against the GUI server and the stand-in launcher:
examples/gui_client/run.mjs (plain JavaScript, no library) and run-with-library.mjs (the client library gui/client,
built as common-chunk ES modules by `npm run build:client` in gui/web). Each checks the file, starts a run, reads what
comes and waits for the end. front.mjs does the same through the front door of the library (connect(), status). variables.mjs (the library again) writes a variable of an ECU before the first step,
steps, and checks what it reads while the simulation stands still: against the stand-in launcher with its stand-in for
the control server, and, when there is one (VEHICLE_SIL_GUI_LAUNCHER), against the real launcher and the ecu_main
example ECUs.

scripts/verify-gui.py runs this file as its own step (example), after the web step; the server step leaves it out.
The bundle is built again here (that needs gui/web/node_modules), so the test never tries an old one."""

from __future__ import annotations

import math
import os
import shutil
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

import real_configs
from conftest import Gui, gui_server, scaled

ROOT = Path(__file__).resolve().parents[3]
EXAMPLES = ROOT / "examples" / "gui_client"
BUNDLE = ROOT / "build" / "gui-client" / "vehicle-sil-gui-client.mjs"
NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(NODE is None, reason="node is not on PATH (the examples need Node 22 or later)")


@pytest.fixture(scope="module")
def bundle(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """Builds the bundle once per pytest run (safe under pytest-xdist -n), so an old one is never tried."""
    shared = (
        tmp_path_factory.getbasetemp().parent
        if os.environ.get("PYTEST_XDIST_WORKER")
        else tmp_path_factory.getbasetemp()
    )
    done = shared / "example_client_bundle.ok"
    failed = shared / "example_client_bundle.err"
    lock = shared / "example_client_bundle.lock"

    def publish(target: Path, text: str) -> None:
        tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
        with tmp.open("w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
        os.replace(tmp, target)

    deadline = time.monotonic() + scaled(60)
    while not done.exists():
        if failed.exists():
            pytest.fail(failed.read_text(encoding="utf-8"))
        try:
            lock.mkdir()
        except FileExistsError:
            if time.monotonic() >= deadline:
                pytest.fail("timed out waiting for another xdist worker to finish npm run build:client")
            time.sleep(0.05)
            continue
        try:
            if not done.exists():
                npm = shutil.which("npm")
                if not npm:
                    msg = "npm is not on PATH: it builds the client library (npm run build:client in gui/web)"
                    publish(failed, msg)
                    pytest.fail(msg)
                out = subprocess.run([npm, "--prefix", str(ROOT / "gui" / "web"), "run", "build:client"],
                                     capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL)
                if out.returncode != 0:
                    msg = f"npm run build:client failed (it needs gui/web/node_modules):\n{out.stdout}{out.stderr}"
                    publish(failed, msg)
                    pytest.fail(msg)
                publish(done, "ok")
        finally:
            lock.rmdir()
    return BUNDLE


@pytest.fixture(scope="module")
def shared_gui(tmp_path_factory: pytest.TempPathFactory, bundle: Path) -> Iterator[Gui]:
    with gui_server(tmp_path_factory.mktemp("example_gui")) as gui:
        yield gui


def run_example(name: str, url: str | None, *args: str) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if k != "VEHICLE_SIL_GUI_URL"}
    if url is not None:
        env["VEHICLE_SIL_GUI_URL"] = url  # not on the command line, where other users could read the token
    return subprocess.run([NODE, str(EXAMPLES / name), *args], capture_output=True, text=True, encoding="utf-8",
                          stdin=subprocess.DEVNULL, env=env, timeout=scaled(90))


@pytest.mark.parametrize("example", ["run.mjs", "run-with-library.mjs"])
@pytest.mark.parametrize("file, code, last", [
    ("simulation.yaml", 0, "result: passed"),
    ("participant-crash.yaml", 1, "result: failed"),
    ("launcher-crash.yaml", 1, "result: none"),
    ("check-error.yaml", 1, "check: failed"),
])
def test_runs_a_configuration_to_its_end(shared_gui: Gui, example: str, file: str, code: int,
                                         last: str) -> None:
    out = run_example(example, shared_gui.url, file, "--timeout", str(math.ceil(scaled(60))),
                      *(["--stop-at-ms", "1000"] if file in {"simulation.yaml", "launcher-crash.yaml"} else []))
    assert out.returncode == code, out.stdout + out.stderr
    assert out.stdout.strip().splitlines()[-1].startswith(last), out.stdout + out.stderr
    assert shared_gui.token not in out.stdout + out.stderr


@pytest.mark.parametrize("example", ["run.mjs", "run-with-library.mjs"])
def test_check_uses_the_same_stop_time_as_the_run(shared_gui: Gui, example: str) -> None:
    # This file's time step is 10 ms: 25 ms is rejected by check, before any run starts.
    out = run_example(example, shared_gui.url, "simulation-step10.yaml", "--stop-at-ms", "25")
    assert out.returncode == 1 and "check: failed" in out.stdout, out.stdout + out.stderr
    assert "started:" not in out.stdout


@pytest.mark.parametrize("example", ["run.mjs", "run-with-library.mjs", "front.mjs"])
@pytest.mark.parametrize("value", ["0", "1000000000001", "1.5"])
def test_stop_time_rejects_out_of_range_values(bundle: Path, example: str, value: str) -> None:
    out = run_example(example, None, "simulation.yaml", "--stop-at-ms", value)
    assert out.returncode == 2 and "--stop-at-ms needs an integer" in out.stderr


@pytest.mark.parametrize("file, code, last", [
    ("simulation.yaml", 0, "result: completed, ok true"),
    ("participant-crash.yaml", 1, "result: failed, ok false"),
    ("launcher-crash.yaml", 1, "result: crashed, ok false"),
    ("check-error.yaml", 1, "error: check-failed (refused)"),
])
def test_front_door_runs_a_configuration_to_its_end(tmp_path: Path, bundle: Path, file: str, code: int,
                                                    last: str) -> None:
    with gui_server(tmp_path) as gui:
        out = run_example("front.mjs", gui.url, file, "--timeout", str(math.ceil(scaled(60))),
                          *(["--stop-at-ms", "1000"] if file in {"simulation.yaml", "launcher-crash.yaml"} else []))
    assert out.returncode == code, out.stdout + out.stderr
    lines = out.stdout.strip().splitlines()
    assert any(line.startswith(last) for line in lines), out.stdout + out.stderr
    assert "status: link online, run none" in lines, out.stdout
    assert gui.token not in out.stdout + out.stderr


@pytest.mark.parametrize("example", ["run.mjs", "run-with-library.mjs"])
def test_says_why_it_cannot(shared_gui: Gui, example: str) -> None:
    wrong = run_example(example, shared_gui.url.split("#", 1)[0] + "#token=wrong", "simulation.yaml")
    missing = run_example(example, shared_gui.url, "no-such-file.yaml")
    # the URL may also come first on the command line
    given = run_example(example, None, shared_gui.url, "check-error.yaml")
    assert wrong.returncode == 1 and "unauthorized" in wrong.stdout, wrong.stdout + wrong.stderr
    assert missing.returncode == 1 and "file-not-found" in missing.stdout, missing.stdout + missing.stderr
    assert given.returncode == 1 and "check: failed" in given.stdout, given.stdout + given.stderr
    usage = run_example(example, None)
    assert usage.returncode == 2 and "VEHICLE_SIL_GUI_URL" in usage.stderr, usage.stdout + usage.stderr


# ---------------------------------------------------------------- variables.mjs


def test_variables_example_with_the_fake_control_server(tmp_path: Path, bundle: Path, control_env: dict) -> None:
    with gui_server(tmp_path, env=control_env) as gui:
        out = run_example("variables.mjs", gui.url, "simulation.yaml", "--write", "Engine", "engine.demand=40",
                          "--expect", "Engine", "engine.speed=600", "--step", "200")
        wrong = run_example("variables.mjs", gui.url, "simulation.yaml", "--write", "Engine", "engine.demand=40",
                            "--expect", "Engine", "engine.speed=1", "--step", "200")
        refused = run_example("variables.mjs", gui.url, "simulation.yaml", "--write", "Engine", "engine.demand=400")
        by_name = run_example("variables.mjs", gui.url, "simulation.yaml", "--write", "Engine", "engine.mode=on",
                              "--expect", "Engine", "engine.mode=1", "--step", "200")
    assert out.returncode == 0, out.stdout + out.stderr
    lines = out.stdout.strip().splitlines()
    assert lines[-1] == "all as expected" and "variables: ended" in lines, out.stdout
    assert "ok   engine.speed is 600 at 200 ms, standing still (expected 600)" in lines, out.stdout
    assert "ok   engine.demand was applied in the step at 0 ms" in lines, out.stdout
    assert wrong.returncode == 1 and "FAIL engine.speed is 600" in wrong.stdout, wrong.stdout + wrong.stderr
    assert refused.returncode == 1 and "FAIL invalid-field: Engine's engine.demand takes a number from 0 to 100" \
        in refused.stdout, refused.stdout + refused.stderr
    assert by_name.returncode == 0, by_name.stdout + by_name.stderr
    for done in (out, wrong, refused, by_name):
        assert gui.token not in done.stdout + done.stderr


def test_variables_example_says_why_there_are_no_variables(tmp_path: Path, bundle: Path, control_env: dict) -> None:
    with gui_server(tmp_path, env={**control_env, "REPLAY_CONTROL": "wrong-token"}) as gui:
        out = run_example("variables.mjs", gui.url, "simulation.yaml")
    assert out.returncode == 1 and any(
        line.startswith("no variables: failed:") for line in out.stdout.splitlines()
    ), out.stdout + out.stderr


REAL = os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")


@pytest.mark.skipif(not REAL or not real_configs.usable(real_configs.examples_dir(REAL)),
                    reason="no real launcher with the ecu_main example next to it (scripts/verify-gui.py --launcher)")
def test_variables_example_with_the_real_launcher(tmp_path: Path, bundle: Path) -> None:
    configs = tmp_path / "configs"
    real_configs.write(configs, real_configs.examples_dir(REAL))
    with gui_server(tmp_path, root=configs, launcher=Path(REAL)) as gui:
        out = run_example("variables.mjs", gui.url, "simulation.yaml")
    assert out.returncode == 0, out.stdout + out.stderr
    lines = out.stdout.strip().splitlines()
    assert lines[-1] == "all as expected", out.stdout
    assert "ok   engine.speed is 1800 at 500 ms, standing still (expected 1800)" in lines, out.stdout
    assert gui.token not in out.stdout + out.stderr
    assert gui.stderr_text() == ""


@pytest.mark.parametrize("example, expected_last", [
    ("run.mjs", "result: passed"),
    ("run-with-library.mjs", "result: passed"),
    ("front.mjs", "result: completed, ok true"),
])
def test_examples_work_with_no_auth_printed_url(tmp_path: Path, bundle: Path, example: str,
                                                expected_last: str) -> None:
    with gui_server(tmp_path, args=("--no-auth",)) as gui:
        assert "#token=" not in gui.url
        out = run_example(example, gui.url, "simulation.yaml", "--timeout", "60", "--stop-at-ms", "1000")
    assert out.returncode == 0, out.stdout + out.stderr
    assert any(line.startswith(expected_last) for line in out.stdout.strip().splitlines()), out.stdout + out.stderr


def test_variables_example_works_with_no_auth(tmp_path: Path, bundle: Path, control_env: dict) -> None:
    with gui_server(tmp_path, args=("--no-auth",), env=control_env) as gui:
        assert "#token=" not in gui.url
        out = run_example("variables.mjs", gui.url, "simulation.yaml", "--write", "Engine", "engine.demand=40",
                          "--expect", "Engine", "engine.speed=600", "--step", "200")
    assert out.returncode == 0, out.stdout + out.stderr
    assert out.stdout.strip().splitlines()[-1] == "all as expected", out.stdout


@pytest.mark.parametrize("example", ["run.mjs", "run-with-library.mjs", "front.mjs"])
def test_tokenless_url_is_rejected_by_default_auth_server(shared_gui: Gui, example: str) -> None:
    tokenless = shared_gui.url.split("#", 1)[0]
    out = run_example(example, tokenless, "simulation.yaml")
    assert out.returncode == 1 and "unauthorized" in out.stdout, out.stdout + out.stderr


# ---------------------------------------------------------------- time-and-stop.mjs


def test_time_and_stop_example_targeted_commands_reconnect_and_stop(tmp_path: Path) -> None:
    """Raw Node example: {instance, run_id} targeting, id correlation (accept + refuse), WS reconnect, stop-session.

    Runs twice sequentially against the same GUI server to verify prior-run replay history cannot poison
    command-id correlation or launcher_state scoping on a subsequent run.
    """
    with gui_server(tmp_path, env={"REPLAY_TICK_MS": "200"}) as gui:
        first = run_example("time-and-stop.mjs", gui.url, "forever.yaml", "--step", "100",
                            "--timeout", str(math.ceil(scaled(60))))
        second = run_example("time-and-stop.mjs", gui.url, "forever.yaml", "--step", "100",
                             "--timeout", str(math.ceil(scaled(60))))
    run_ids: list[str] = []
    for out in (first, second):
        assert out.returncode == 0, out.stdout + out.stderr
        lines = out.stdout.strip().splitlines()
        started_line = next((line for line in lines if line.startswith("started: instance=") and "run_id=" in line), "")
        assert started_line, out.stdout
        run_ids.append(started_line.split("run_id=", 1)[1])
        assert any("http ack: step id=1" in line for line in lines), out.stdout
        assert any("command event: id=1 command=step accepted=true" in line for line in lines), out.stdout
        assert any("command event: id=2 command=resume accepted=true" in line for line in lines), out.stdout
        assert any("command event: id=3 command=step accepted=false reason=not-paused" in line for line in lines), out.stdout
        # Under default token auth, WS reconnect sends after_stream_seq and receives delta replay (non-null replay_after).
        reconnect_line = next((line for line in lines if line.startswith("reconnected:")), "")
        assert "replay_after=" in reconnect_line and "replay_after=null" not in reconnect_line, out.stdout
        assert any(line.startswith("stop-session ack: instance=") and "run_id=" in line for line in lines), out.stdout
        assert lines[-1] == "result: stopped", out.stdout
        assert gui.token not in out.stdout + out.stderr
    assert run_ids[0] != run_ids[1], run_ids


def test_time_and_stop_example_with_no_auth_and_usage_errors(tmp_path: Path) -> None:
    """Under --no-auth, reconnect falls back to full replay (replay_after=null); bad options return exit 2."""
    with gui_server(tmp_path, args=("--no-auth",), env={"REPLAY_TICK_MS": "200"}) as gui:
        assert "#token=" not in gui.url
        out = run_example("time-and-stop.mjs", gui.url, "forever.yaml", "--step", "100",
                          "--timeout", str(math.ceil(scaled(60))))
    assert out.returncode == 0, out.stdout + out.stderr
    lines = out.stdout.strip().splitlines()
    assert any("replay_after=null" in line for line in lines), out.stdout
    assert lines[-1] == "result: stopped", out.stdout

    bad_step = run_example("time-and-stop.mjs", None, "forever.yaml", "--step", "0")
    assert bad_step.returncode == 2 and "--step needs an integer" in bad_step.stderr
    missing_url = run_example("time-and-stop.mjs", None, "forever.yaml")
    assert missing_url.returncode == 2 and "VEHICLE_SIL_GUI_URL" in missing_url.stderr


# ---------------------------------------------------------------- out-of-process connect() -> stop() & immediate flush


def _run_node_module(bundle: Path, url: str, code: str) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if k != "VEHICLE_SIL_GUI_URL"}
    env["VEHICLE_SIL_GUI_URL"] = url
    env["VEHICLE_SIL_GUI_CLIENT_URL"] = bundle.as_uri()
    env["VEHICLE_SIL_GUI_LOW_URL"] = bundle.with_name("vehicle-sil-gui-low.mjs").as_uri()
    return subprocess.run(
        [NODE, "--input-type=module", "-e", code],
        capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL,
        env=env, timeout=scaled(60),
    )


def test_connect_immediate_actions_and_flushing_end_to_end(tmp_path: Path, bundle: Path, control_env: dict) -> None:
    """Sender (WsGateway/Hub) + receiver (Connection/Front) end-to-end:
    - connect() -> stop() when idle rejects with ActionError('not-running', ..., 'refused')
    - separate process connect() -> time.pause() / variable.write() / run.stop() awaits initial WS sync
      and flushes synced, command, operation, and error frames immediately (< BATCH_MS).
    """
    idle_stop_code = """
const { ActionError, connect } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const front = await connect({ baseUrl: u.href, token });
try {
  await front.run.stop();
  console.log('UNEXPECTED_OK');
  process.exit(1);
} catch (err) {
  if (!(err instanceof ActionError) || err.code !== 'not-running' || err.outcome !== 'refused') {
    console.error('WRONG_ERROR', err);
    process.exit(1);
  }
  console.log(`idle-stop: ${err.code} (${err.outcome})`);
} finally {
  front.close();
}
"""
    start_and_wait_code = """
const { connect, until } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const { getLowClient } = await import(process.env.VEHICLE_SIL_GUI_LOW_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const front = await connect({ baseUrl: u.href, token });
try {
  await front.run.start({}, { file: 'forever.yaml' });
  await until(
    front.status,
    (s) => s.link === 'online' && (s.run === 'running' || s.run === 'paused'),
    { timeoutMs: 15_000 },
  );
  await until(
    getLowClient(front).variables.state,
    (v) => v.status === 'ready',
    { timeoutMs: 15_000 },
  );
  console.log('READY');
} finally {
  front.close();
}
"""
    immediate_control_and_stop_code = """
const { connect, until } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const { createFrontWithTransport, getLowClient, webSocketFactory } = await import(process.env.VEHICLE_SIL_GUI_LOW_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';

// 1. Fresh client calls variable.write() immediately after connect() while link === 'connecting':
const tWrite = performance.now();
const writer = await connect({ baseUrl: u.href, token });
await writer.variable('Engine.engine.demand').write(40);
const writeMs = performance.now() - tWrite;
writer.close();

// 2. Fresh client calls time.pause() immediately after connect() while link === 'connecting',
//    and also verifies WS error frame flushes immediately end-to-end:
const tPause = performance.now();
let rawSocket = null;
const baseSocket = webSocketFactory({ origin: u.origin });
const front = createFrontWithTransport({
  baseUrl: u.href,
  token,
  socket: (wsUrl, handlers) => {
    rawSocket = baseSocket(wsUrl, handlers);
    return rawSocket;
  },
});
await front.synced();
await front.time.pause();
const pauseMs = performance.now() - tPause;

const errorSeen = new Promise((resolve) => {
  const off = getLowClient(front).connection.onBatch((batch) => {
    if (batch.some((m) => m && typeof m === 'object' && m.type === 'error' && m.code === 'invalid-watch')) {
      off();
      resolve(performance.now());
    }
  });
});
const tErr = performance.now();
rawSocket.send(JSON.stringify({ type: 'watch', id: -1 }));
const errorMs = (await errorSeen) - tErr;

// 3. Fresh client calls run.stop() immediately after connect() while link === 'connecting':
const stopper = await connect({ baseUrl: u.href, token });
await stopper.run.stop();
const ended = await until(
  front.status,
  (s) => s.run === 'ended' || s.run === 'crashed',
  { timeoutMs: 15_000 },
);
console.log(JSON.stringify({ pauseMs, writeMs, errorMs, end: ended.result?.end, ok: ended.result?.ok }));
stopper.close();
front.close();
"""
    with gui_server(tmp_path, env=control_env) as gui:
        idle = _run_node_module(bundle, gui.url, idle_stop_code)
        assert idle.returncode == 0, idle.stdout + idle.stderr
        assert idle.stdout.strip() == "idle-stop: not-running (refused)", idle.stdout

        started = _run_node_module(bundle, gui.url, start_and_wait_code)
        assert started.returncode == 0 and started.stdout.strip() == "READY", started.stdout + started.stderr

        stopped = _run_node_module(bundle, gui.url, immediate_control_and_stop_code)
        assert stopped.returncode == 0, stopped.stdout + stopped.stderr
        import json
        payload = json.loads(stopped.stdout.strip().splitlines()[-1])
        assert payload["end"] == "stopped" and payload["ok"] is True, payload
        assert isinstance(payload["errorMs"], (int, float)) and payload["errorMs"] >= 0, payload

        idle_after = _run_node_module(bundle, gui.url, idle_stop_code)
        assert idle_after.returncode == 0, idle_after.stdout + idle_after.stderr
        assert idle_after.stdout.strip() == "idle-stop: not-running (refused)", idle_after.stdout


@pytest.mark.skipif(not REAL or not real_configs.usable(real_configs.examples_dir(REAL)),
                    reason="no real launcher with the ecu_main example next to it (scripts/verify-gui.py --launcher)")
def test_connect_then_stop_immediately_with_the_real_launcher(tmp_path: Path, bundle: Path) -> None:
    """Out-of-process verification against the real C++ launcher:
    Process 1 starts simulation.yaml; Process 2 calls connect() -> front.run.stop() immediately."""
    configs = tmp_path / "configs"
    real_configs.write(configs, real_configs.examples_dir(REAL))
    start_code = """
const { connect, until } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const front = await connect({ baseUrl: u.href, token });
try {
  await front.run.start({ speed: 0.5 }, { file: 'simulation.yaml' });
  await until(front.status, (s) => s.run === 'running', { timeoutMs: 30_000 });
  console.log('RUNNING');
} finally {
  front.close();
}
"""
    stop_code = """
const { connect, until } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const front = await connect({ baseUrl: u.href, token });
try {
  await front.run.stop();
  const settled = await until(
    front.status,
    (s) => s.run === 'ended' || s.run === 'crashed',
    { timeoutMs: 30_000 },
  );
  console.log(`stopped: end=${settled.result?.end} ok=${settled.result?.ok}`);
} finally {
  front.close();
}
"""
    with gui_server(tmp_path, root=configs, launcher=Path(REAL)) as gui:
        started = _run_node_module(bundle, gui.url, start_code)
        assert started.returncode == 0 and started.stdout.strip() == "RUNNING", started.stdout + started.stderr
        stopped = _run_node_module(bundle, gui.url, stop_code)
        assert stopped.returncode == 0, stopped.stdout + stopped.stderr
        assert stopped.stdout.strip() == "stopped: end=stopped ok=True" or \
            stopped.stdout.strip() == "stopped: end=stopped ok=true", stopped.stdout


@pytest.mark.skipif(not REAL or not real_configs.usable(real_configs.examples_dir(REAL)),
                    reason="no real launcher with the ecu_main example next to it (scripts/verify-gui.py --launcher)")
def test_four_stage_write_enqueue_step_and_run_until_zero_sleep_with_real_launcher(tmp_path: Path,
                                                                                   bundle: Path) -> None:
    """Real C++ launcher + ecu_main: connect() -> start_paused -> enqueue() -> step()/runUntil() -> applied()
    with competing scheduled writes and ZERO fixed sleep."""
    import json

    configs = tmp_path / "configs"
    real_configs.write(configs, real_configs.examples_dir(REAL))
    code = """
const { connect, until } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const { getLowClient } = await import(process.env.VEHICLE_SIL_GUI_LOW_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const front = await connect({ baseUrl: u.href, token });
try {
  const run = await front.run.start(
    { start_paused: true },
    { file: 'forever.yaml', waitUntil: 'ready', timeoutMs: 30_000 },
  );
  const low = getLowClient(front);
  const session = low.session.session.get();
  const catalog = low.variables.state.get();
  if (session?.id !== run.run_id || run.status.get().state !== 'paused' ||
      session.launcherState?.holding !== true || session.launcherState.paused_at_ns !== 0n ||
      catalog.run_id !== run.run_id || catalog.status !== 'ready') {
    throw new Error('paused start completed before the target stopped at 0 ns and its catalog was ready');
  }
  await until(
    low.variables.state,
    (v) => v.status === 'ready' && v.peers.length === 2 && v.peers.every((p) => p.connected && p.variables.length > 0),
    { timeoutMs: 30_000 },
  );
  const throttle = run.variable('Engine.engine.throttle');

  // 1. Immediate write while paused before step 0 -> step(10) -> applied at 0 ms (zero sleep)
  const q1 = await throttle.enqueue(50);
  await run.time.step(10);
  const r1 = await q1.applied();

  // 2. Competing scheduled writes at 50 ms and 100 ms -> writing stays true until both apply
  const q2 = await throttle.enqueue(80, { atMs: 50 });
  const q3 = await throttle.enqueue(20, { atMs: 100 });
  const writingBefore50 = throttle.get().writing;

  await run.time.runUntil(50);
  const r2 = await q2.applied();
  const writingAt50 = throttle.get().writing;

  await run.time.runUntil(100);
  const r3 = await q3.applied();
  const writingAt100 = throttle.get().writing;

  await run.stop();
  await run.done({ timeoutMs: 30_000 });
  console.log(JSON.stringify({ r1, r2, r3, writingBefore50, writingAt50, writingAt100 }));
} finally {
  front.close();
}
"""
    with gui_server(tmp_path, root=configs, launcher=Path(REAL)) as gui:
        out = _run_node_module(bundle, gui.url, code)
    assert out.returncode == 0, out.stdout + out.stderr
    payload = json.loads(out.stdout.strip().splitlines()[-1])
    assert payload["r1"]["applied_at_ms"] == 0 and payload["r1"]["value"] == 50 and payload["r1"]["late"] is False, payload
    assert payload["r2"]["applied_at_ms"] == 50 and payload["r2"]["value"] == 80 and payload["r2"]["late"] is False, payload
    assert payload["r3"]["applied_at_ms"] == 100 and payload["r3"]["value"] == 20 and payload["r3"]["late"] is False, payload
    assert (payload["writingBefore50"], payload["writingAt50"], payload["writingAt100"]) == (True, True, False), payload
    assert gui.stderr_text() == ""


@pytest.mark.skipif(not REAL or not real_configs.usable(real_configs.examples_dir(REAL)),
                    reason="no real launcher with the ecu_main example next to it (scripts/verify-gui.py --launcher)")
def test_sweep_max_speed_run_until_collect_matches_timeline_with_real_launcher(tmp_path: Path,
                                                                               bundle: Path) -> None:
    """Real C++ launcher + ecu_main: front.sweep() with speed:'max' + runUntilMs + collect (including
    runUntilMs: 0 from holding, mid-ramp runUntilMs: 120, and run-to-end stop_at_ms: 120) collects values
    matching the recorded Timeline's final values with zero fixed sleep."""
    import json
    from vehicle_sil_control.timeline import Timeline

    configs = tmp_path / "configs"
    real_configs.write(configs, real_configs.examples_dir(REAL))
    code = """
const { connect } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const front = await connect({ baseUrl: u.href, token, waitForSync: true });
try {
  const results = await front.sweep(
    [
      {
        name: 'step-zero',
        intent: { speed: 'max', record: ['Engine.engine.speed', 'Dashboard.dashboard.engine_speed'] },
        runUntilMs: 0,
        collect: ['Engine.engine.speed', 'Dashboard.dashboard.engine_speed'],
      },
      {
        name: 'mid-ramp-120',
        intent: { speed: 'max', record: ['Engine.engine.speed', 'Dashboard.dashboard.engine_speed'] },
        runUntilMs: 120,
        collect: ['Engine.engine.speed', 'Dashboard.dashboard.engine_speed'],
      },
      {
        name: 'run-to-end-120',
        intent: {
          speed: 'max',
          record: ['Engine.engine.speed', 'Dashboard.dashboard.engine_speed'],
          stop_at_ms: 120,
        },
        collect: ['Engine.engine.speed', 'Dashboard.dashboard.engine_speed'],
      },
    ],
    { file: 'forever.yaml', timeoutMs: 30_000 },
  );
  const timelines = [];
  for (const r of results) {
    if (!r.timeline_url) {
      throw new Error(`missing timeline_url for case ${r.name}`);
    }
    timelines.push(await front.timeline({ url: r.timeline_url }));
  }
  console.log(JSON.stringify({ results, timelines }));
} finally {
  front.close();
}
"""
    with gui_server(tmp_path, root=configs, launcher=Path(REAL)) as gui:
        out = _run_node_module(bundle, gui.url, code)
    assert out.returncode == 0, out.stdout + out.stderr
    payload = json.loads(out.stdout.strip().splitlines()[-1])
    results = payload["results"]
    timelines = payload["timelines"]
    assert len(results) == 3 and len(timelines) == 3

    # runUntilMs-paused cases guarantee exact stop timestamps; run-to-end (stop_at_ms=120)
    # may stop one 10 ms step before stop_at_ms (last_ms=110) under CPU load.
    exact_target_ms_by_case: list[int | None] = [0, 120, None]
    for case_res, raw_tl, exact_target_ms in zip(results, timelines, exact_target_ms_by_case):
        assert case_res["ok"] is True and case_res["error"] is None, case_res
        assert case_res["timeline_url"], case_res
        tl = Timeline.from_dict(raw_tl)
        sampled_by_var = {
            s["variable"]: s
            for s in raw_tl.get("series", [])
            if isinstance(s, dict) and s.get("source") == "sampled"
        }
        for var_key, collected in case_res["values"].items():
            assert collected is not None, (case_res["name"], var_key, case_res["values"])
            if exact_target_ms is None:
                series = sampled_by_var.get(var_key)
                assert series is not None, (
                    f"{case_res['name']} {var_key}: missing sampled series in {sorted(sampled_by_var)}"
                )
                last_ms = series.get("last_ms")
                assert last_ms is not None and 110 <= last_ms <= 120, (
                    f"{case_res['name']} {var_key}: sampled series last_ms={last_ms!r} not in [110, 120]"
                )
                probe_ms: int | float = last_ms
            else:
                probe_ms = exact_target_ms
            expected = tl.value_at(var_key, probe_ms)
            assert expected is not None, (case_res["name"], var_key, probe_ms)
            assert collected == expected, (
                f"{case_res['name']} {var_key}: collected={collected!r} != timeline({probe_ms}ms)={expected!r}"
            )

    # Sanity-check engine speed actually progressed across step 0 -> 120 ms (not stuck at 0):
    assert results[0]["values"]["Engine.engine.speed"] > 0, results[0]
    assert results[1]["values"]["Engine.engine.speed"] > results[0]["values"]["Engine.engine.speed"], results
    assert results[2]["values"]["Engine.engine.speed"] >= results[1]["values"]["Engine.engine.speed"] - 50, results
    assert gui.stderr_text() == ""


def test_step_zero_parameters_and_if_current_with_stub_control_server(tmp_path: Path, bundle: Path,
                                                                      control_env: dict) -> None:
    """PR4a end-to-end over real HTTP/WS: Step-0 `{ parameters }` via `front.run.start(..., { parameters })`,
    `run.staged_operation`, `if_current` conflict refusal, and recent `run_id` retention & non-reuse."""
    import json

    code = """
const { ActionError, connect } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const f1 = await connect({ baseUrl: u.href, token, waitForSync: true });
const f2 = await connect({ baseUrl: u.href, token, waitForSync: true });
try {
  // 1. Step-0 parameter staging via start(..., { parameters })
  const h1 = await f1.run.start(
    {},
    { file: 'simulation.yaml', parameters: { 'Engine.engine.mode': 1 }, waitUntil: 'ready' },
  );
  if (!h1.staged_operation) throw new Error('expected run.staged_operation');
  const stagedOp = await h1.staged_operation.applied({ allowPausedWait: true, timeoutMs: 15_000 });
  if (stagedOp.state !== 'applied') throw new Error(`unexpected stagedOp state: ${stagedOp.state}`);

  // 2. Concurrent start from f2 while h1 is active is refused (0 side effects)
  let conflictErr = null;
  try {
    await f2.run.start({}, { file: 'simulation.yaml' });
  } catch (err) {
    conflictErr = err;
  }
  if (!(conflictErr instanceof ActionError) || conflictErr.outcome !== 'refused') {
    throw new Error(`expected refused ActionError, got ${conflictErr}`);
  }

  const postRun = async (ifCurrent) => {
    const res = await fetch(new URL('api/run', u.href), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': u.origin,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ file: 'simulation.yaml', if_current: ifCurrent }),
    });
    const body = await res.json();
    return { status: res.status, code: body?.error?.code ?? null };
  };

  // 3. Stale if_current HTTP call is refused with 409 session-changed
  const staleRes = await postRun({ instance: h1.instance, run_id: null });
  if (staleRes.status !== 409 || staleRes.code !== 'session-changed') {
    throw new Error(`expected 409 session-changed, got ${JSON.stringify(staleRes)}`);
  }

  // 4. Stop h1 -> status retains recent run_id/target; next run gets a distinct non-reused run_id
  await h1.stop();
  const done1 = await h1.done({ timeoutMs: 15_000 });
  if (!done1.ok) throw new Error(`h1 failed: ${done1.message}`);
  const endedStatus = f1.status.get();
  if (endedStatus.run !== 'ended' || endedStatus.run_id !== h1.run_id || endedStatus.target?.run_id !== h1.run_id) {
    throw new Error(`ended status did not retain target: ${JSON.stringify(endedStatus)}`);
  }
  if (f1.run.current() !== null || h1.active) {
    throw new Error('expected no current active handle after end');
  }

  // Stale if_current: { run_id: null } after h1 ended is still refused with 409 session-changed
  const postEndStale = await postRun({ instance: h1.instance, run_id: null });
  if (postEndStale.status !== 409 || postEndStale.code !== 'session-changed') {
    throw new Error(`expected post-end 409 session-changed, got ${JSON.stringify(postEndStale)}`);
  }

  const h2 = await f1.run.start({}, { file: 'simulation.yaml', waitUntil: 'ready' });
  if (h2.run_id === h1.run_id) {
    throw new Error(`run_id was reused: ${h1.run_id} === ${h2.run_id}`);
  }
  await h2.stop();
  await h2.done({ timeoutMs: 15_000 });
  console.log(JSON.stringify({
    r1: h1.run_id,
    r2: h2.run_id,
    stagedSeq: stagedOp.seq,
    conflictCode: conflictErr.code,
    retainedRunId: endedStatus.target.run_id,
  }));
} finally {
  f1.close();
  f2.close();
}
"""
    with gui_server(tmp_path, env=control_env) as gui:
        out = _run_node_module(bundle, gui.url, code)
    assert out.returncode == 0, out.stdout + out.stderr
    payload = json.loads(out.stdout.strip().splitlines()[-1])
    assert payload["r1"] != payload["r2"], payload
    assert payload["retainedRunId"] == payload["r1"], payload
    assert payload["stagedSeq"] == 1, payload
    assert payload["conflictCode"] in {"already-running", "starting", "session-changed"}, payload


@pytest.mark.skipif(not REAL or not real_configs.usable(real_configs.examples_dir(REAL)),
                    reason="no real launcher with the ecu_main example next to it (scripts/verify-gui.py --launcher)")
def test_if_current_conflict_retention_and_step_zero_with_real_launcher(tmp_path: Path, bundle: Path) -> None:
    """Real C++ launcher + ecu_main over HTTP/WS: concurrent `if_current` start conflict,
    recent `run_id` retention & non-reuse across runs, and Step-0 guard without auto-stopping."""
    import json

    configs = tmp_path / "configs"
    real_configs.write(configs, real_configs.examples_dir(REAL))
    code = """
const { ActionError, connect } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const f1 = await connect({ baseUrl: u.href, token, waitForSync: true });
const f2 = await connect({ baseUrl: u.href, token, waitForSync: true });
try {
  // 1. Concurrent conditional start race (`if_current: { instance, run_id: null }`):
  //    exactly one client obtains RunHandle and the loser rejects with ActionError(..., 'refused').
  const [res1, res2] = await Promise.allSettled([
    f1.run.start({ start_paused: true }, { file: 'forever.yaml', waitUntil: 'ready' }),
    f2.run.start({ start_paused: true }, { file: 'forever.yaml', waitUntil: 'ready' }),
  ]);
  const wins = [res1, res2].filter((r) => r.status === 'fulfilled');
  const losses = [res1, res2].filter((r) => r.status === 'rejected');
  if (wins.length !== 1 || losses.length !== 1) {
    throw new Error(`expected 1 win / 1 loss, got wins=${wins.length} losses=${losses.length}`);
  }
  const winner = res1.status === 'fulfilled' ? f1 : f2;
  const h1 = wins[0].value;
  const err = losses[0].reason;
  if (!(err instanceof ActionError) || err.outcome !== 'refused') {
    throw new Error(`expected refused ActionError, got ${err}`);
  }

  // 2. Stop h1 and verify recent run_id retained in status.target after end and NOT reused on next run.
  await h1.stop();
  await h1.done({ timeoutMs: 30_000 });

  const retained = winner.status.get();
  if (retained.run !== 'ended' || retained.run_id !== h1.run_id || retained.target?.run_id !== h1.run_id) {
    throw new Error(`expected retained target ${h1.run_id}, got ${JSON.stringify(retained)}`);
  }

  const postRun = async (ifCurrent) => {
    const res = await fetch(new URL('api/run', u.href), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': u.origin,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ file: 'forever.yaml', if_current: ifCurrent }),
    });
    const body = await res.json();
    return { status: res.status, code: body?.error?.code ?? null };
  };

  // Replaying stale if_current: { instance, run_id: null } is refused with 409 session-changed.
  const staleRes = await postRun({ instance: h1.instance, run_id: null });
  if (staleRes.status !== 409 || staleRes.code !== 'session-changed') {
    throw new Error(`expected 409 session-changed, got ${JSON.stringify(staleRes)}`);
  }

  // Start h2 with a Step-0 parameter on ecu_main (which has no role:'parameter' vars):
  // h2 starts and pauses at t=0, rejects 'not-parameter' ('unknown') without auto-stopping, leaving h2 alive to stop explicitly.
  let step0Err = null;
  try {
    await winner.run.start(
      {},
      { file: 'forever.yaml', parameters: { 'Engine.engine.throttle': 50 }, waitUntil: 'ready' },
    );
  } catch (e) {
    step0Err = e;
  }
  if (!(step0Err instanceof ActionError) || step0Err.code !== 'not-parameter' || step0Err.outcome !== 'unknown') {
    throw new Error(`expected not-parameter unknown ActionError, got ${step0Err}`);
  }
  const h2 = winner.run.current();
  if (!h2 || h2.run_id === h1.run_id || !h2.active) {
    throw new Error(`expected active non-reused h2 after Step-0 failure, got ${h2?.run_id}`);
  }
  await h2.stop();
  await h2.done({ timeoutMs: 30_000 });

  // Confirm h1.run_id cannot be reused via stale if_current after h2 ended.
  const reusedTargetRes = await postRun(h1.target);
  if (reusedTargetRes.status !== 409 || reusedTargetRes.code !== 'session-changed') {
    throw new Error(`expected 409 session-changed for h1.target, got ${JSON.stringify(reusedTargetRes)}`);
  }

  console.log(JSON.stringify({
    h1: h1.run_id,
    h2: h2.run_id,
    lossCode: err.code,
    step0Code: step0Err.code,
  }));
} finally {
  f1.close();
  f2.close();
}
"""
    with gui_server(tmp_path, root=configs, launcher=Path(REAL)) as gui:
        out = _run_node_module(bundle, gui.url, code)
    assert out.returncode == 0, out.stdout + out.stderr
    payload = json.loads(out.stdout.strip().splitlines()[-1])
    assert payload["h1"] != payload["h2"], payload
    assert payload["lossCode"] in {"starting", "already-running", "session-changed"}, payload
    assert payload["step0Code"] == "not-parameter", payload
    assert gui.stderr_text() == ""


def test_pr4b_run_ops_and_cross_client_conflict_against_real_server(
    tmp_path: Path,
    bundle: Path,
    control_env: dict,
) -> None:
    """Exercises PR4b readSnapshot, stepAndRead, queryCanWindow, and cross-client 409 step-in-progress over real HTTP/WS."""
    import json

    code = r"""
const { ActionError, connect } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const f1 = await connect({ baseUrl: u.href, token, waitForSync: true, timeoutMs: 20_000 });
const f2 = await connect({ baseUrl: u.href, token, waitForSync: true, timeoutMs: 20_000 });
try {
  const run = await f1.run.start({ start_paused: true }, { file: 'simulation.yaml', waitUntil: 'ready', timeoutMs: 20_000 });
  const run2 = f2.run.current();
  if (!run2 || run2.run_id !== run.run_id) {
    throw new Error(`f2 did not observe active run ${run.run_id}`);
  }

  // 1. readSnapshot on holding paused run: known var + unknown peer ('missing') + unknown var ('missing').
  const snap0 = await run.readSnapshot({
    speed: 'Engine.engine.speed',
    dottedRef: { peer: 'Engine', name: 'engine.demand' },
    unknownPeer: 'GhostEcu.any',
    unknownVar: 'Engine.does_not_exist',
  });
  if (snap0.run_state !== 'paused' || typeof snap0.sim_ns !== 'bigint') {
    throw new Error(`unexpected snap0: ${JSON.stringify(snap0, (_k, v) => typeof v === 'bigint' ? v.toString() : v)}`);
  }
  if (snap0.readings.unknownPeer.status !== 'missing' || snap0.readings.unknownVar.status !== 'missing') {
    throw new Error(`expected missing statuses, got ${JSON.stringify(snap0.readings)}`);
  }

  // Advance past initial stub holding gate (stub control server does not mirror launcher holding=true) so stepAndRead pre-read matches P.
  await run.time.step(10);

  // 2. stepAndRead 1-HTTP with write + stepMs + string & VariableRef read.
  const step1 = await run.stepAndRead({
    writes: { 'Engine.engine.demand': 42 },
    stepMs: 10,
    read: {
      demand: { peer: 'Engine', name: 'engine.demand' },
      speed: 'Engine.engine.speed',
      ghost: 'GhostEcu.any',
    },
  });
  if (step1.time.delta_ms !== 10 || step1.time.to_ms !== 20 || typeof step1.time.to_ns !== 'bigint') {
    throw new Error(`unexpected step1.time`);
  }
  if (step1.writes['Engine.engine.demand'].status !== 'applied' || !step1.all_writes_applied) {
    throw new Error(`expected applied write, got ${JSON.stringify(step1.writes)}`);
  }
  if (step1.readings.demand.status !== 'observed' || step1.readings.demand.value !== 42) {
    throw new Error(`expected demand=42, got ${JSON.stringify(step1.readings.demand)}`);
  }
  if (step1.readings.ghost.status !== 'missing' || step1.status !== 'partial' || step1.error !== null) {
    throw new Error(`expected reading-only partial with error:null, got status=${step1.status} error=${step1.error}`);
  }

  // 3. Cross-client conflict: f1 runs a larger stepAndRead while f2 races a second stepAndRead -> 409 step-in-progress ('refused').
  const [r1, r2] = await Promise.allSettled([
    run.stepAndRead({ stepMs: 200, read: { demand: 'Engine.engine.demand' } }),
    run2.stepAndRead({ stepMs: 10, read: { demand: 'Engine.engine.demand' } }),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  let conflictCode = null;
  if (rejected.length === 1) {
    const err = rejected[0].reason;
    if (!(err instanceof ActionError) || err.code !== 'step-in-progress' || err.outcome !== 'refused') {
      throw new Error(`expected 409 step-in-progress refused, got ${err}`);
    }
    conflictCode = err.code;
  } else if (fulfilled.length !== 2) {
    throw new Error(`unexpected race outcome: fulfilled=${fulfilled.length} rejected=${rejected.length}`);
  }

  // 4. queryCanWindow on a run without record_can resolves non-reject 'not-recorded'.
  const canRes = await run.queryCanWindow(step1.time);
  if (canRes.status !== 'not-recorded') {
    throw new Error(`expected not-recorded CAN window, got ${JSON.stringify(canRes)}`);
  }

  // 5. Stop run: stub control server may freeze ended snapshot (observed or ecu-disconnected without stale values)
  //    OR explicitly refuse 'snapshot-unavailable' (never stale Watch values).
  await run.stop();
  await run.done({ timeoutMs: 20_000 });
  let snapEnded;
  let endedOutcome = null;
  try {
    snapEnded = await run.readSnapshot({ demand: 'Engine.engine.demand' });
  } catch (err) {
    if (!(err instanceof ActionError) || err.code !== 'snapshot-unavailable' || err.outcome !== 'refused') {
      throw new Error(`expected ended snapshot or snapshot-unavailable refused, got ${err}`);
    }
    endedOutcome = err.code;
  }
  if (endedOutcome === null) {
    const ser = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
    if (
      !snapEnded ||
      snapEnded.target?.instance !== run.instance ||
      snapEnded.target?.run_id !== run.run_id ||
      snapEnded.run_state !== 'ended' ||
      snapEnded.holding !== false ||
      typeof snapEnded.sim_ms !== 'number' ||
      typeof snapEnded.sim_ns !== 'bigint'
    ) {
      throw new Error(`unexpected snapEnded: ${ser(snapEnded)}`);
    }
    const demand = snapEnded.readings?.demand;
    if (demand?.peer !== 'Engine' || demand?.name !== 'engine.demand') {
      throw new Error(`unexpected snapEnded demand identity: ${ser(snapEnded)}`);
    }
    if (demand.status === 'observed') {
      if (demand.value !== 42 || typeof demand.sample_ms !== 'number' || typeof demand.sample_ns !== 'bigint') {
        throw new Error(`unexpected observed snapEnded: ${ser(snapEnded)}`);
      }
      endedOutcome = 'ended-observed';
    } else if (demand.status === 'ecu-disconnected') {
      if (
        demand.last_value !== null ||
        demand.last_sample_ms !== null ||
        demand.last_sample_ns !== null ||
        demand.last_sample_seq !== null ||
        'value' in demand
      ) {
        throw new Error(`stale value leaked into ecu-disconnected snapEnded: ${ser(snapEnded)}`);
      }
      endedOutcome = 'ended-ecu-disconnected';
    } else {
      throw new Error(`unexpected snapEnded demand status: ${ser(snapEnded)}`);
    }
  }

  // 6. Start a second run -> replaced handle refuses readSnapshot with 0-HTTP session-changed.
  const runB = await f1.run.start({ start_paused: true }, { file: 'simulation.yaml', waitUntil: 'ready', timeoutMs: 20_000 });
  let replacedCode = null;
  try {
    await run.readSnapshot({ demand: 'Engine.engine.demand' });
    throw new Error('expected session-changed on replaced run');
  } catch (err) {
    if (!(err instanceof ActionError) || err.code !== 'session-changed' || err.outcome !== 'refused') {
      throw new Error(`expected session-changed refused on replaced run, got ${err}`);
    }
    replacedCode = err.code;
  }
  await runB.stop();
  await runB.done({ timeoutMs: 20_000 });

  console.log(JSON.stringify({
    runId: run.run_id,
    step1ToMs: step1.time.to_ms,
    conflictCode,
    canStatus: canRes.status,
    endedOutcome,
    replacedCode,
  }));
} finally {
  f1.close();
  f2.close();
}
"""
    with gui_server(tmp_path, env=control_env) as gui:
        out = _run_node_module(bundle, gui.url, code)
    assert out.returncode == 0, out.stdout + out.stderr
    payload = json.loads(out.stdout.strip().splitlines()[-1])
    assert payload["step1ToMs"] == 20, payload
    assert payload["canStatus"] == "not-recorded", payload
    assert payload["endedOutcome"] in {"ended-observed", "ended-ecu-disconnected", "snapshot-unavailable"}, payload
    assert payload["replacedCode"] == "session-changed", payload
    assert gui.stderr_text() == ""


@pytest.mark.skipif(
    not REAL or not real_configs.usable(real_configs.examples_dir(REAL)),
    reason="no real launcher with the ecu_main example next to it (scripts/verify-gui.py --launcher)",
)
def test_pr4b_run_ops_with_real_launcher(tmp_path: Path, bundle: Path) -> None:
    """Real C++ launcher + ecu_main over HTTP/WS: readSnapshot, stepAndRead, queryCanWindow, and post-end retention."""
    import json

    configs = tmp_path / "configs"
    real_configs.write(configs, real_configs.examples_dir(REAL))
    code = r"""
const { ActionError, connect } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const f1 = await connect({ baseUrl: u.href, token, waitForSync: true, timeoutMs: 30_000 });
const f2 = await connect({ baseUrl: u.href, token, waitForSync: true, timeoutMs: 30_000 });
try {
  const run = await f1.run.start(
    { start_paused: true, record_can: true },
    { file: 'forever.yaml', waitUntil: 'ready', timeoutMs: 30_000 },
  );
  const run2 = f2.run.current();
  if (!run2 || run2.run_id !== run.run_id) {
    throw new Error(`f2 did not see active run ${run.run_id}`);
  }

  // 1. readSnapshot at initial hold
  const snap0 = await run.readSnapshot({
    rpm: 'Engine.engine.speed',
    throttle: { peer: 'Engine', name: 'engine.throttle' },
    ghost: 'UnknownPeer.missing',
  });
  if (snap0.run_state !== 'paused' || snap0.holding !== true || snap0.readings.ghost.status !== 'missing') {
    throw new Error(`unexpected snap0: ${JSON.stringify(snap0, (_k, v) => typeof v === 'bigint' ? v.toString() : v)}`);
  }

  // 2. stepAndRead with write + stepMs + string & VariableRef read
  const step1 = await run.stepAndRead({
    writes: { 'Engine.engine.throttle': 60 },
    stepMs: 50,
    read: {
      rpm: 'Engine.engine.speed',
      throttle: { peer: 'Engine', name: 'engine.throttle' },
    },
  });
  if (step1.status !== 'ok' || !step1.all_writes_applied || !step1.time.initial_hold) {
    throw new Error(`unexpected step1: ${JSON.stringify(step1, (_k, v) => typeof v === 'bigint' ? v.toString() : v)}`);
  }
  if (step1.readings.rpm.status !== 'observed' || typeof step1.readings.rpm.sample_ns !== 'bigint') {
    throw new Error(`expected observed rpm with bigint sample_ns`);
  }

  // 3. queryCanWindow on the completed StepWindow (frames & j1939)
  const canFrames = await run.queryCanWindow(step1.time);
  const canJ1939 = await run.queryCanWindow(step1.time, { mode: 'j1939' });
  if (canFrames.status !== 'complete' || canFrames.count < 1) {
    throw new Error(`expected complete CAN frames, got ${JSON.stringify(canFrames, (_k, v) => typeof v === 'bigint' ? v.toString() : v)}`);
  }
  if (canJ1939.status !== 'complete') {
    throw new Error(`expected complete J1939 window, got ${JSON.stringify(canJ1939, (_k, v) => typeof v === 'bigint' ? v.toString() : v)}`);
  }

  // 4. Stop run -> readSnapshot still works on ended run, and queryCanWindow stays available!
  await run.stop();
  await run.done({ timeoutMs: 30_000 });
  const snapEnded = await run.readSnapshot({ rpm: 'Engine.engine.speed' });
  const canAfterEnd = await run.queryCanWindow(step1.time);
  if (snapEnded.run_state !== 'ended' || canAfterEnd.status !== 'complete') {
    throw new Error(`post-end queries failed: snap=${snapEnded.run_state} can=${canAfterEnd.status}`);
  }

  console.log(JSON.stringify({
    toMs: step1.time.to_ms,
    rpm: step1.readings.rpm.value,
    frameCount: canFrames.count,
    j1939Count: canJ1939.count,
    endedState: snapEnded.run_state,
  }));
} finally {
  f1.close();
  f2.close();
}
"""
    with gui_server(tmp_path, root=configs, launcher=Path(REAL)) as gui:
        out = _run_node_module(bundle, gui.url, code)
    assert out.returncode == 0, out.stdout + out.stderr
    payload = json.loads(out.stdout.strip().splitlines()[-1])
    assert payload["toMs"] == 50, payload
    assert payload["frameCount"] >= 1, payload
    assert payload["endedState"] == "ended", payload
    assert gui.stderr_text() == ""


def test_write_partial_receipt_real_gui_server_http_to_client(tmp_path: Path, bundle: Path) -> None:
    """Real GuiServer HTTP POST /api/write response (partial receipt + full rejection) -> real @vehicle-sil/gui-client.

    Holds back WebSocket `operation` frames in the Node client until each HTTP write rejects, proving that
    `@vehicle-sil/gui-client` decodes per-ECU rejection diagnostics directly from the real GUI Server's
    `WriteResponse.operation_record` payload with zero fabricated test fields.
    """
    import asyncio
    import json

    from fake_runtime import FakeRun, FakeRuntime, default_check_result, in_process_gui
    from vehicle_sil_gui import contracts as C
    from vehicle_sil_gui.source import (
        OperationInfo, PeerInfo, SnapshotInfo, StartCatalogInfo, StartCatalogRow, TargetInfo, TimeInfo,
    )

    (tmp_path / "simple.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")

    class _AutoHoldRun(FakeRun):
        def start(self, sink) -> None:
            super().start(sink)
            loop = asyncio.get_running_loop()

            def _boot() -> None:
                if self.finished.is_set() or self.sink is None:
                    return
                ok = {"ok": True, "reason": None, "message": None}
                self.emit("run_start", run="simple.yaml")
                self.emit("phase", phase="running")
                self.emit("control_server", address="127.0.0.1:50051", tls=False, credentials=True)
                self.emit(
                    "state",
                    run="simple.yaml",
                    rev=1,
                    phase="running",
                    paused=True,
                    paused_at_ms=0,
                    paused_at_ns=0,
                    holding=True,
                    time_epoch=1,
                    speed=1,
                    pacing="on-time",
                    stop={"requests": 0, "by": None},
                    scenario=False,
                    handed_over=False,
                    scenario_over_at_ms=None,
                    allowed={
                        "pause": {"ok": False, "reason": "paused", "message": None},
                        "resume": ok,
                        "step": ok,
                        "run_until": ok,
                        "speed": ok,
                        "stop": ok,
                        "write": ok,
                    },
                    outside=[],
                )

            loop.call_soon(_boot)

    class _AutoHoldRuntime(FakeRuntime):
        async def start_run(self, spec):
            self._next_pid += 1
            run = _AutoHoldRun(spec, pid=self._next_pid, on_done=self._active.discard)
            self.runs.append(run)
            self._active.add(run)
            return run

    class _PartialReceiptSource:
        def __init__(self) -> None:
            self._seq = 0

        def start(self, sink) -> None:
            sink.on_time(TimeInfo(0, True, False, False, holding=True, time_epoch=1))
            sink.on_peers([
                PeerInfo(
                    "Engine", "1", True,
                    [{
                        "name": "engine.demand", "type": "real", "role": "parameter", "writable": True,
                        "unit": "", "min": 0.0, "max": 100.0, "step": None, "description": "", "enum": None,
                        "availability": None,
                    }],
                    virtual_time=True,
                    connection_id=1,
                    has_agent=True,
                    simulation_state="Running",
                ),
                PeerInfo(
                    "Receiver", "1", True,
                    [{
                        "name": "receiver.flag", "type": "bool", "role": "parameter", "writable": True,
                        "unit": "", "min": None, "max": None, "step": None, "description": "", "enum": None,
                        "availability": None,
                    }],
                    virtual_time=True,
                    connection_id=2,
                    has_agent=True,
                    simulation_state="Running",
                ),
            ], [])
            sink.on_initial_catalog(StartCatalogInfo(rows=(
                StartCatalogRow("Engine", 1, ""),
                StartCatalogRow("Receiver", 2, ""),
            )))
            sink.on_synced()

        async def write(self, writes, at_ns, late, timeout, *, targets=None):
            self._seq += 1
            return self._seq

        async def wait_queued(self, seq, timeout):
            if seq == 1:
                return OperationInfo(seq, False, [
                    TargetInfo("Engine", "queued"),
                    TargetInfo("Receiver", "rejected", reason="queue full", applied_writes=0, failed_write=0),
                ])
            return OperationInfo(seq, True, [
                TargetInfo("Engine", "rejected", reason="not writable now", applied_writes=0, failed_write=0),
                TargetInfo("Receiver", "rejected", reason="queue full", applied_writes=0, failed_write=0),
            ])

        async def read_snapshot(self, peers, timeout, *, settle=True):
            return SnapshotInfo(TimeInfo(0, True, False, False, holding=True), {p: None for p in peers}, True)

        async def close(self) -> None:
            return None

    async def fake_check(_argv, _req, _descriptions=None, _text=None):
        return 0, default_check_result("simple.yaml", participants=("Engine", "Receiver"))

    code = r"""
const capturedWrites = [];
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const res = await realFetch(input, init);
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (urlStr.includes('/api/write')) {
    const clone = res.clone();
    capturedWrites.push({ status: res.status, body: await clone.json() });
  }
  return res;
};

// Drop WS `operation` frames so diagnostics MUST come solely from the real GuiServer HTTP 200 WriteResponse.
const RealWebSocket = globalThis.WebSocket;
class HoldOperationWebSocket extends RealWebSocket {
  addEventListener(type, listener, options) {
    if (type !== 'message') return super.addEventListener(type, listener, options);
    const wrapped = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg && msg.type === 'operation') return;
      } catch {
        // non-JSON frame: pass through
      }
      if (typeof listener === 'function') listener.call(this, ev);
      else listener.handleEvent(ev);
    };
    return super.addEventListener(type, wrapped, options);
  }
  set onmessage(handler) {
    if (!handler) {
      super.onmessage = null;
      return;
    }
    super.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg && msg.type === 'operation') return;
      } catch {
        // pass through
      }
      handler.call(this, ev);
    };
  }
}
globalThis.WebSocket = HoldOperationWebSocket;

const { ActionError, connect } = await import(process.env.VEHICLE_SIL_GUI_CLIENT_URL);
const { getLowClient } = await import(process.env.VEHICLE_SIL_GUI_LOW_URL);
const u = new URL(process.env.VEHICLE_SIL_GUI_URL);
const token = new URLSearchParams(u.hash.slice(1)).get('token') ?? '';
u.hash = '';
const front = await connect({ baseUrl: u.href, token, waitForSync: true, timeoutMs: 15_000 });
const low = getLowClient(front);
try {
  // 1. Step-0 partial receipt via real POST /api/write (Engine=queued, Receiver=rejected)
  let startErr = null;
  try {
    await front.run.start(
      {},
      {
        file: 'simple.yaml',
        parameters: { 'Engine.engine.demand': 40, 'Receiver.receiver.flag': true },
        waitUntil: 'ready',
        timeoutMs: 5_000,
      },
    );
  } catch (err) {
    startErr = err;
  }
  if (!(startErr instanceof ActionError) || startErr.code !== 'write-not-queued') {
    const ser = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
    throw new Error(
      `expected ActionError(write-not-queued), got ${startErr} ` +
      `status=${ser(front.status.get())} ` +
      `vars=${ser(low.variables.state.get())} ` +
      `ls=${ser(low.session.session.get()?.launcherState ?? null)}`
    );
  }

  // 2. Direct multi-ECU write full rejection via real POST /api/write (no WS operation frame delivered)
  let writeErr = null;
  try {
    await front.writeVariables(
      { 'Engine.engine.demand': 50, 'Receiver.receiver.flag': false },
      { allowPausedWait: true, timeoutMs: 15_000 },
    );
  } catch (err) {
    writeErr = err;
  }
  if (!(writeErr instanceof ActionError)) {
    throw new Error(`expected ActionError on full rejection, got ${writeErr}`);
  }

  console.log(JSON.stringify({
    capturedWrites,
    startErr: {
      code: startErr.code,
      outcome: startErr.outcome,
      detail: startErr.detail,
      operation: startErr.operation,
    },
    writeErr: {
      code: writeErr.code,
      outcome: writeErr.outcome,
      operation: writeErr.operation,
    },
  }));
} finally {
  front.close();
}
"""

    async def scenario() -> dict:
        runtime = _AutoHoldRuntime()
        async with in_process_gui(
            tmp_path,
            runtime=runtime,
            check_fn=fake_check,
            source=lambda _addr, _tok: _PartialReceiptSource(),
        ) as env:
            url = f"http://127.0.0.1:{env.port}/#token={env.token}"
            run_env = {k: v for k, v in os.environ.items() if k != "VEHICLE_SIL_GUI_URL"}
            run_env["VEHICLE_SIL_GUI_URL"] = url
            run_env["VEHICLE_SIL_GUI_CLIENT_URL"] = bundle.as_uri()
            run_env["VEHICLE_SIL_GUI_LOW_URL"] = bundle.with_name("vehicle-sil-gui-low.mjs").as_uri()
            proc = await asyncio.create_subprocess_exec(
                NODE, "--input-type=module", "-e", code,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                stdin=asyncio.subprocess.DEVNULL,
                env=run_env,
            )
            try:
                stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=scaled(60))
            except TimeoutError:
                proc.kill()
                await proc.communicate()
                raise
            stdout = stdout_b.decode("utf-8", errors="replace")
            stderr = stderr_b.decode("utf-8", errors="replace")
            assert proc.returncode == 0, stdout + stderr
            return json.loads(stdout.strip().splitlines()[-1])

    result = asyncio.run(scenario())

    # Verify raw HTTP responses came verbatim from real GuiServer WriteResponse (no fabricated keys)
    writes = result["capturedWrites"]
    assert len(writes) == 2, writes
    for w in writes:
        assert w["status"] == 200, w
        C.WriteResponse.model_validate(w["body"])
        assert "status" not in w["body"] and "peers" not in w["body"], w

    assert writes[0]["body"]["all_queued"] is False
    assert writes[0]["body"]["operation_record"]["peers"]["Receiver"]["reason"] == "queue full"

    # Verify @vehicle-sil/gui-client preserved full per-ECU diagnostics from HTTP 200 alone
    start_op = result["startErr"]["operation"]
    assert start_op["seq"] == 1 and start_op["state"] == "queued" and start_op["done"] is False
    assert start_op["peers"]["Engine"]["state"] == "queued"
    assert start_op["peers"]["Receiver"] == {
        "state": "rejected",
        "applied_at_ms": None,
        "late": False,
        "reason": "queue full",
        "applied_writes": 0,
        "failed_write": 0,
    }

    write_op = result["writeErr"]["operation"]
    assert write_op["seq"] == 2 and write_op["state"] == "rejected" and write_op["done"] is True
    assert write_op["peers"]["Engine"]["reason"] == "not writable now"
    assert write_op["peers"]["Receiver"]["reason"] == "queue full"






