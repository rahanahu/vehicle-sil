"""The security requirements, against the real server: token, Host, Origin, no CORS, headers, paths, names."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import unquote

import aiohttp
import pytest
from conftest import CONFIGS, REPLAY, Client, Gui, gui_server, is_synced, read_line, run_async, run_stub_gui, stop_server, wait_until


@pytest.fixture(scope="module")
def gui(tmp_path_factory) -> Iterator[Gui]:
    with gui_server(tmp_path_factory.mktemp("security-gui")) as g:
        yield g

API = [("GET", "api/app"), ("GET", "api/configs"), ("GET", "api/session"), ("POST", "api/check"),
       ("POST", "api/run"), ("POST", "api/stop-session"), ("POST", "api/time"), ("GET", "api/dashboard"),
       ("GET", "api/scenarios"), ("GET", "api/recording"), ("GET", "api/config"), ("POST", "api/describe"),
       ("POST", "api/runs/r1/can/exports"), ("GET", "api/runs/r1/can/exports/e1")]


async def request(c: Client, method: str, path: str, headers: dict, body: bytes = b"{}") -> aiohttp.ClientResponse:
    async with c.http.request(method, f"{c.gui.base}/{path}", headers=headers,
                              data=body if method == "POST" else None) as r:
        await r.read()
        return r


def test_every_api_needs_the_token(gui: Gui) -> None:
    async def main(c: Client) -> None:
        for method, path in API:
            for auth in (None, "Bearer", "Bearer wrong", f"Basic {gui.token}", f"Bearer {gui.token}x",
                         f"Bearer {gui.token[:-1]}"):
                headers = {"Origin": gui.origin, "Content-Type": "application/json"}
                if auth is not None:
                    headers["Authorization"] = auth
                r = await request(c, method, path, headers)
                assert r.status == 401, (method, path, auth)
                assert r.headers["WWW-Authenticate"] == "Bearer"
            # The token in the query string is not accepted (it would end up in logs and history).
            r = await request(c, method, f"{path}?token={gui.token}",
                              {"Origin": gui.origin, "Content-Type": "application/json"})
            assert r.status == 401
        status, _ = await c.get("api/app")
        assert status == 200
    run_async(main, gui)
    assert gui.token not in gui.stderr_text()


def test_only_the_servers_own_host_is_answered(gui: Gui) -> None:
    async def main(c: Client) -> None:
        # localhost is refused too: a browser may try ::1 first, where another program could listen.
        for host in ("evil.example", f"evil.example:{gui.port}", f"127.0.0.1:{gui.port + 1}", "127.0.0.1",
                     f"0.0.0.0:{gui.port}", f"[::1]:{gui.port}", f"localhost:{gui.port}", f"LOCALHOST:{gui.port}"):
            for path in ("api/app", "", "index.html"):
                r = await request(c, "GET", path, {**gui.headers(), "Host": host})
                assert r.status == 403, (host, path)
        r = await request(c, "GET", "api/app", {**gui.headers(origin=None), "Host": f"127.0.0.1:{gui.port}"})
        assert r.status == 200
    run_async(main, gui)


def test_changes_need_the_servers_own_origin(gui: Gui) -> None:
    async def main(c: Client) -> None:
        for origin in (None, "null", "http://evil.example", f"http://127.0.0.1:{gui.port + 1}",
                       f"https://127.0.0.1:{gui.port}", "http://127.0.0.1:4200", f"http://localhost:{gui.port}"):
            for path in ("api/check", "api/run", "api/stop-session", "api/time"):
                status, body = await c.post(path, {"file": "simulation.yaml"}, origin=origin)
                assert status == 403 and body["error"]["code"] == "forbidden-origin", (origin, path)
            if origin is not None:  # a GET from another page is refused too
                status, _ = await c.get("api/app", origin=origin)
                assert status == 403
        status, _ = await c.post("api/check", {"file": "simulation.yaml"})
        assert status == 200
        status, _ = await c.get("api/app", origin=None)  # same-origin GETs may come without Origin
        assert status == 200
    run_async(main, gui)


def test_no_cors_and_no_preflight(gui: Gui) -> None:
    async def main(c: Client) -> None:
        r = await request(c, "OPTIONS", "api/run", {"Origin": gui.origin, "Access-Control-Request-Method": "POST",
                                                     "Access-Control-Request-Private-Network": "true"})
        assert r.status == 403
        r = await request(c, "OPTIONS", "api/run", {"Origin": "http://evil.example"})
        assert r.status == 403
        for method, path in API:
            r = await request(c, method, path, {**gui.headers(), "Content-Type": "application/json"})
            assert not any(h.lower().startswith("access-control-") for h in r.headers), path
    run_async(main, gui)


def test_post_bodies_must_be_json(gui: Gui) -> None:
    async def main(c: Client) -> None:
        # A form post (what another page could send without a preflight) is refused.
        status, body = await c.post("api/check", raw=b"file=simulation.yaml",
                                    content_type="application/x-www-form-urlencoded")
        assert status == 415
        status, body = await c.post("api/check", raw=b"{not json")
        assert status == 400 and body["error"]["code"] == "invalid-json"
        status, body = await c.post("api/check", raw=b"[1]")
        assert status == 400 and body["error"]["code"] == "invalid-json"
        status, body = await c.post("api/run", raw=b'{"file": "' + b"x" * 100_000 + b'"}')
        assert status == 413  # api/check takes more (the text of a configuration): test_config_text.py
    run_async(main, gui)


def test_response_headers(gui: Gui) -> None:
    async def main(c: Client) -> None:
        for path, headers in (("api/app", gui.headers()), ("", {}), ("index.html", {}), ("run", {}),
                              ("api/nothing", gui.headers()), ("missing.js", {})):
            r = await request(c, "GET", path, headers)
            csp = r.headers.get("Content-Security-Policy", "")
            assert "script-src 'self'" in csp and "frame-ancestors 'none'" in csp and "unsafe-eval" not in csp
            assert r.headers["X-Content-Type-Options"] == "nosniff", path
            assert r.headers["Referrer-Policy"] == "no-referrer", path
            if path.startswith("api/"):
                assert r.headers["Cache-Control"] == "no-store", path
                assert r.headers["Content-Type"].startswith("application/json")
        r = await request(c, "GET", "api/nothing", gui.headers())
        assert r.status == 404
    run_async(main, gui)


def test_your_own_screen_is_served_from_its_directory_only(tmp_path: Path) -> None:
    # --web: the files of the given directory, with the same checks and headers as the sample screen.
    web = tmp_path / "screen"
    (web / "assets").mkdir(parents=True)
    (web / "index.html").write_text("<!doctype html><title>mine</title>")
    (web / "assets" / "app.js").write_text("export {};")
    (web / ".env").write_text("SECRET=1")
    (web / "notes.md").write_text("x")
    (tmp_path / "outside.js").write_text("secret")
    symlinks = sys.platform != "win32"
    if symlinks:
        os.symlink(tmp_path / "outside.js", web / "out.js")
        os.symlink(web / "assets" / "app.js", web / "in.js")  # a link to a file of the screen is not served either
        os.symlink(tmp_path, web / "up")
    async def main(c: Client) -> None:
        gui = c.gui
        navigate = {"Sec-Fetch-Mode": "navigate", "Accept": "text/html"}
        for path in ("", "index.html", "some/route", "settings/foo"):
            r = await request(c, "GET", path, navigate)
            assert r.status == 200 and "<title>mine</title>" in await r.text(), path
            assert "script-src 'self'" in r.headers["Content-Security-Policy"], path
            assert r.headers["X-Content-Type-Options"] == "nosniff", path
        # A route is the page only when the browser loads a page; a fetch whose base URL is a route (api/app
        # under /settings/) gets a 404, not the page in place of JSON.
        r = await request(c, "GET", "settings/foo", {"Accept": "text/html"})  # no Sec-Fetch-Mode: Accept
        assert r.status == 200
        for headers in ({"Sec-Fetch-Mode": "cors", "Accept": "*/*"}, {"Accept": "application/json"}, {}):
            for path in ("settings/api/app", "settings/ws", "some/route"):
                r = await request(c, "GET", path, headers)
                assert r.status == 404, (path, headers)
        r = await request(c, "GET", "sw.js", {"Service-Worker": "script"})
        assert r.status == 404 and "service worker" in await r.text()
        (web / "sw.js").write_text("self.addEventListener('fetch', () => {});")
        r = await request(c, "GET", "sw.js", {"Service-Worker": "script"})
        assert r.status == 404
        r = await request(c, "GET", "assets/app.js", {})
        assert r.status == 200 and r.headers["Content-Type"] == "text/javascript; charset=utf-8"
        for path in (".env", "notes.md", "../outside.js", "%2e%2e/outside.js", "assets/../../outside.js",
                     "missing.js", "out.js", "in.js", "up/outside.js", "panels/x.js",
                     "can-exports/", "can-exports/some-ticket", "can-exports/some-ticket/sub/file.asc"):
            r = await request(c, "GET", path, {})
            assert r.status == 404, path
            assert "secret" not in await r.text(), path
        # The API still needs the token, and Host and Origin are checked.
        r = await request(c, "GET", "api/app", {})
        assert r.status == 401
        r = await request(c, "GET", "", {"Host": "localhost:" + str(gui.port)})
        assert r.status == 403
    run_stub_gui(main, tmp_path, web_dir=web)
    (tmp_path / "empty").mkdir()
    project = tmp_path / "project"  # a project, not its build: it would serve package.json and the sources
    project.mkdir()
    (project / "index.html").write_text("<!doctype html>")
    (project / "package.json").write_text("{}")
    from vehicle_sil_gui import cli
    import io
    from contextlib import redirect_stderr
    for bad in (tmp_path / "missing", tmp_path / "empty", web / "index.html", project):
        buf = io.StringIO()
        with redirect_stderr(buf):
            rc = cli.main(["--no-browser", "--launcher", str(REPLAY), "--root", str(CONFIGS), "--web", str(bad)])
        err = buf.getvalue()
        assert rc == 2 and "--web" in err, (bad, err)
        if bad == project:
            assert "package.json" in err and "dist" in err


def test_paths_outside_the_root_are_refused(tmp_path: Path) -> None:
    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)
    (tmp_path / "secret.yaml").write_text("vehicle_sil_simulation: 3\nparticipants:\n  - name: Secret\n")
    (tmp_path / "secretdir").mkdir()
    (tmp_path / "secretdir" / "s.yaml").write_text("vehicle_sil_simulation: 3\n")
    (root / "notes.txt").write_text("x")
    symlinks = sys.platform != "win32"
    if symlinks:
        os.symlink(tmp_path / "secret.yaml", root / "escape.yaml")
        os.symlink(tmp_path / "secretdir", root / "escapedir")
    async def main(c: Client) -> None:
        cases = {"../secret.yaml": "outside-root", "sub/../../secret.yaml": "outside-root",
                 str(tmp_path / "secret.yaml"): "outside-root", "..\\secret.yaml": "invalid-path",
                 "notes.txt": "not-a-configuration", "missing.yaml": "file-not-found", "": "invalid-path"}
        if symlinks:
            cases.update({"escape.yaml": "outside-root", "escapedir/s.yaml": "outside-root"})
        for file, code in cases.items():
            for path in ("api/check", "api/run"):
                status, body = await c.post(path, {"file": file})
                assert body["error"]["code"] == code and status in (400, 404), (path, file, body)
        status, body = await c.get("api/configs")
        listed = [f["path"] for f in body["files"]]
        assert "simulation.yaml" in listed and not any("escape" in p or "secret" in p for p in listed)
    run_stub_gui(main, tmp_path, root=root)


def test_only_participants_of_the_file_can_be_disabled_or_manual(gui: Gui) -> None:
    async def main(c: Client) -> None:
        for key in ("disable", "manual"):  # both go to the launcher in its request file
            for names in (["Nobody"], ["Engine", "Nobody"], ["engine"]):
                for path in ("api/check", "api/run"):
                    status, body = await c.post(path, {"file": "simulation.yaml", key: names})
                    assert status == 400 and body["error"]["code"] == "unknown-participant", (path, key, names)
                    assert "Engine, Dashboard, Logger" in body["error"]["message"]
            for names in ("Engine", [1], ["Engine", "Engine"], {"Engine": True}):
                status, body = await c.post("api/check", {"file": "simulation.yaml", key: names})
                assert status == 400 and body["error"]["code"] == "invalid-field", (key, names)
        for speed in (True, 0, -1, 1e7, 1e-7, "fast", "Infinity", [2]):
            status, body = await c.post("api/run", {"file": "simulation.yaml", "speed": speed})
            assert status == 400 and body["error"]["code"] == "invalid-field", speed
        status, body = await c.post("api/run", raw=b'{"file": "simulation.yaml", "speed": NaN}')
        assert status == 400
        status, body = await c.post("api/run", {"file": "simulation.yaml", "start_paused": "yes"})
        assert status == 400 and body["error"]["code"] == "invalid-field"
        status, body = await c.get("api/session")
        assert body["session"] is None  # nothing was started by any of these
    run_async(main, gui)


def test_websocket_needs_origin_and_token(gui: Gui) -> None:
    async def main(c: Client) -> None:
        for origin in (None, "http://evil.example", f"http://127.0.0.1:{gui.port + 1}"):
            with pytest.raises(aiohttp.WSServerHandshakeError) as e:
                await c.ws(origin=origin)
            assert e.value.status == 403
        for auth in ({"token": "wrong"}, {"token": gui.token + "x"}, {"type": "hello", "token": gui.token},
                     {"token": None}):
            sock = await c.ws(auth=auth if "type" not in auth else False)
            if "type" in auth:
                await sock.send(auth)
            got = await sock.until(lambda m: True)
            assert got[0]["type"] == "error" and got[0]["code"] == "unauthorized"
            msg = await sock.ws.receive()
            assert msg.type == aiohttp.WSMsgType.CLOSE and msg.data == 4401
        # The token in the URL is not accepted either: the first message must carry it.
        ws = await c.http.ws_connect(f"ws://127.0.0.1:{gui.port}/ws?token={gui.token}",
                                     headers={"Origin": gui.origin})
        await ws.send_str("{}")
        msg = await ws.receive()
        assert '"unauthorized"' in msg.data
        await ws.close()
    run_async(main, gui)


def test_dev_origin_is_accepted_only_when_given(tmp_path: Path) -> None:
    import io
    from contextlib import redirect_stderr
    from vehicle_sil_gui import cli

    dev = "http://127.0.0.1:4200"
    async def main(c: Client) -> None:
        # Through the dev server's proxy, Host and Origin are the dev server's.
        status, _ = await c.post("api/check", {"file": "simulation.yaml"}, origin=dev, host="127.0.0.1:4200")
        assert status == 200
        ws = await c.http.ws_connect(f"ws://127.0.0.1:{c.gui.port}/ws", headers={"Origin": dev})
        await ws.close()
        status, _ = await c.post("api/check", {"file": "simulation.yaml"}, origin="http://127.0.0.1:4201")
        assert status == 403
    run_stub_gui(main, tmp_path, dev_origin=dev)
    for bad in ("http://evil.example:4200", "https://127.0.0.1:4200", "http://127.0.0.1", "*",
                "http://127.0.0.1:4200/", "http://localhost:4200"):
        buf = io.StringIO()
        with redirect_stderr(buf):
            rc = cli.main(["--no-browser", "--launcher", str(REPLAY), "--root", str(CONFIGS), "--dev-origin", bad])
        assert rc == 2 and "--dev-origin" in buf.getvalue(), bad


def test_the_server_listens_on_loopback_only(gui: Gui) -> None:
    import socket
    addresses = {a[4][0] for a in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)} - {"127.0.0.1"}
    addresses = {a for a in addresses if not a.startswith("127.")}
    if not addresses:
        pytest.skip("no non-loopback IPv4 address to try")
    for address in addresses:
        with pytest.raises(OSError):
            socket.create_connection((address, gui.port), timeout=2).close()


@pytest.mark.skipif(sys.platform == "win32", reason="file modes, and BROWSER as a script")
def test_the_browser_is_not_given_the_token(tmp_path: Path) -> None:
    # Another user of the computer can read the command line of a process (/proc/<pid>/cmdline): the browser is
    # given a file that only this user can read, which forwards to the URL with the token.
    record = tmp_path / "browser.json"
    tmp = tmp_path / "browser.json.tmp"
    script = tmp_path / "browser.py"
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, os, stat, sys\n"
        "from urllib.parse import unquote\n"
        "info = {'argv': sys.argv[1:]}\n"
        "path = unquote(sys.argv[1][len('file://'):]) if sys.argv[1].startswith('file://') else None\n"
        "if path and os.path.exists(path):\n"
        "    info['mode'] = stat.S_IMODE(os.stat(path).st_mode)\n"
        "    with open(path, encoding='utf-8') as f:\n"
        "        info['content'] = f.read()\n"
        f"with open({str(tmp)!r}, 'w', encoding='utf-8') as f:\n"
        "    json.dump(info, f)\n"
        f"os.replace({str(tmp)!r}, {str(record)!r})\n")
    script.chmod(0o755)
    with gui_server(tmp_path, browser=True, env={"BROWSER": str(script)}) as gui:
        assert wait_until(record.exists, 10)
        info = json.loads(record.read_text(encoding="utf-8"))
        assert all(gui.token not in a for a in info["argv"]), info["argv"]
        assert info["argv"][0].startswith("file://") and info["mode"] == 0o600
        assert gui.url in info["content"]
        page = Path(unquote(info["argv"][0][len("file://"):]))
    assert not page.exists()  # removed, at the latest when the server ends


# ---------------------------------------------------------------- --no-auth


def test_no_auth_startup_output_json_and_stderr(tmp_path: Path) -> None:
    # Default --json: has #token=, pid, instance, and no "auth" key.
    with gui_server(tmp_path) as default_gui:
        assert default_gui.info is not None
        assert "#token=" in default_gui.info["url"]
        assert default_gui.info["pid"] == default_gui.proc.pid
        assert isinstance(default_gui.info["instance"], str) and len(default_gui.info["instance"]) > 0
        assert "auth" not in default_gui.info
        assert "WARNING: --no-auth" not in default_gui.stderr_text()

        async def check_instance(c: Client) -> None:
            status, app = await c.get("api/app")
            assert status == 200 and app["instance"] == default_gui.info["instance"]

        run_async(check_instance, default_gui)

    # --no-auth --json --dev-origin: clean URLs without #token=, explicit "auth": False, stderr warning.
    dev = "http://127.0.0.1:4200"
    with gui_server(tmp_path, args=("--no-auth", "--dev-origin", dev)) as gui:
        assert gui.info == {
            "vehicle_sil_gui": 5,
            "url": f"http://127.0.0.1:{gui.port}/",
            "port": gui.port,
            "pid": gui.proc.pid,
            "instance": gui.info["instance"],
            "dev_url": f"{dev}/",
            "auth": False,
        }
        assert "#token=" not in gui.url
        assert gui.token == ""
        err = gui.stderr_text()
        assert "WARNING: --no-auth" in err and "token authentication is disabled" in err

    # Non---json startup: prints clean URL without #token=, stderr warning, no "(it has the token)".
    stderr = tmp_path / "plain.err"
    with open(stderr, "wb") as err_file:
        proc = subprocess.Popen(
            [sys.executable, "-m", "vehicle_sil_gui", "--no-browser", "--no-auth",
             "--launcher", str(REPLAY), "--root", str(CONFIGS)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=err_file)
    try:
        line = read_line(proc, 20).strip()
        assert line.startswith("http://127.0.0.1:") and line.endswith("/") and "#token=" not in line
    finally:
        stop_server(proc)
    err = stderr.read_text(encoding="utf-8", errors="replace")
    assert "WARNING: --no-auth" in err
    assert "(it has the token)" not in err
    assert "open the URL above; Ctrl+C stops the server" in err


@pytest.mark.skipif(sys.platform == "win32", reason="BROWSER as a script")
def test_no_auth_browser_opens_url_directly_without_token(tmp_path: Path) -> None:
    record = tmp_path / "browser.json"
    tmp = tmp_path / "browser.json.tmp"
    script = tmp_path / "browser.py"
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        f"with open({str(tmp)!r}, 'w', encoding='utf-8') as f:\n"
        "    json.dump({'argv': sys.argv[1:]}, f)\n"
        f"os.replace({str(tmp)!r}, {str(record)!r})\n")
    script.chmod(0o755)
    with gui_server(tmp_path, browser=True, args=("--no-auth",), env={"BROWSER": str(script)}) as gui:
        assert wait_until(record.exists, 10)
        info = json.loads(record.read_text(encoding="utf-8"))
        assert info["argv"] == [f"http://127.0.0.1:{gui.port}/"]
        assert "#token=" not in info["argv"][0]


def test_no_auth_allows_http_and_websocket_without_token(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        # HTTP API works without Authorization header (and ignores stale Authorization header).
        for auth_header in (None, "stale-token"):
            status, app = await c.get("api/app", token=auth_header)
            assert status == 200 and app["vehicle_sil_gui"] == 5
        status, configs = await c.get("api/configs", token=None)
        assert status == 200 and any(f["path"] == "simulation.yaml" for f in configs["files"])
        status, check = await c.post("api/check", {"file": "simulation.yaml"}, token=None)
        assert status == 200 and check["check"]["result"] == "passed"

        # Raw WebSocket without sending any auth message immediately receives hello + synced.
        raw_ws = await c.ws(auth=False)
        got = await raw_ws.until(is_synced)
        assert got[0]["type"] == "hello" and got[0]["vehicle_sil_gui"] == 5
        assert got[-1]["type"] == "synced"
        await raw_ws.close()

        # Existing client sending {"type": "auth", "token": ""} or stale token also works without error.
        for payload in ({"token": ""}, {"token": "stale-token"}):
            sock = await c.ws(auth=payload)
            got = await sock.until(is_synced)
            assert got[0]["type"] == "hello" and not any(m["type"] == "error" for m in got)
            await sock.close()
    run_stub_gui(main, tmp_path, auth=False)


def test_no_auth_preserves_all_other_security_boundaries(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)
    (tmp_path / "secret.yaml").write_text("vehicle_sil_simulation: 3\nparticipants:\n  - name: Secret\n")
    web = tmp_path / "screen"
    web.mkdir()
    (web / "index.html").write_text("<!doctype html><title>screen</title>")
    (web / "sw.js").write_text("self.addEventListener('fetch', () => {});")
    dev = "http://127.0.0.1:4200"

    async def main(c: Client) -> None:
        gui = c.gui
        # 1. Host header check still enforced (including localhost and wrong port).
        for host in ("evil.example", f"127.0.0.1:{gui.port + 1}", f"localhost:{gui.port}", f"[::1]:{gui.port}"):
            r = await request(c, "GET", "api/app", {"Host": host})
            assert r.status == 403, host

        # 2. Origin header check still enforced on POST, GET with foreign Origin, and WebSocket.
        for origin in (None, "null", "http://evil.example", "http://127.0.0.1:4201",
                       f"http://localhost:{gui.port}"):
            status, body = await c.post("api/check", {"file": "simulation.yaml"}, token=None, origin=origin)
            assert status == 403 and body["error"]["code"] == "forbidden-origin", origin
            if origin is not None:
                status, _ = await c.get("api/app", token=None, origin=origin)
                assert status == 403, origin
            with pytest.raises(aiohttp.WSServerHandshakeError) as e:
                await c.ws(auth=False, origin=origin)
            assert e.value.status == 403, origin

        # --dev-origin is accepted for both HTTP and WS (without token).
        status, _ = await c.post("api/check", {"file": "simulation.yaml"}, token=None,
                                 origin=dev, host="127.0.0.1:4200")
        assert status == 200
        ws = await c.ws(auth=False, origin=dev)
        got = await ws.until(is_synced)
        assert got[0]["type"] == "hello"
        await ws.close()

        # 3. CORS / preflight still forbidden and no Access-Control-* headers emitted.
        r = await request(c, "OPTIONS", "api/run", {"Origin": gui.origin, "Access-Control-Request-Method": "POST"})
        assert r.status == 403
        r = await request(c, "GET", "api/app", {})
        assert r.status == 200 and not any(h.lower().startswith("access-control-") for h in r.headers)

        # 4. CSP and security headers still enforced.
        for path in ("api/app", "", "index.html"):
            r = await request(c, "GET", path, {})
            csp = r.headers.get("Content-Security-Policy", "")
            assert "script-src 'self'" in csp and "frame-ancestors 'none'" in csp and "unsafe-eval" not in csp
            assert r.headers["X-Content-Type-Options"] == "nosniff"
            assert r.headers["Referrer-Policy"] == "no-referrer"
            assert r.headers["X-Frame-Options"] == "DENY"
            if path.startswith("api/"):
                assert r.headers["Cache-Control"] == "no-store"

        # 5. POST non-JSON Content-Type still refused (415).
        status, _ = await c.post("api/check", raw=b"file=simulation.yaml",
                                 content_type="application/x-www-form-urlencoded", token=None)
        assert status == 415

        # 6. Path traversal / --root restriction still enforced.
        status, body = await c.post("api/check", {"file": "../secret.yaml"}, token=None)
        assert status == 400 and body["error"]["code"] == "outside-root"

        # 7. --no-save still enforced.
        status, cfg = await c.get("api/config?file=simulation.yaml", token=None)
        assert status == 200
        status, body = await c.post("api/config", {"file": "simulation.yaml", "text": cfg["text"],
                                                   "stamp": cfg["stamp"]}, token=None)
        assert status == 403 and body["error"]["code"] == "save-disabled"

        # 8. External connect target restriction still enforced.
        status, body = await c.post("api/run", {"file": "connect.yaml", "connect": {"ETH_EXT": "fake0"}},
                                    token=None)
        assert status == 400 and body["error"]["code"] == "target-not-listed"

        # 9. Panel key and Service-Worker refusal still enforced.
        r = await request(c, "GET", "panels/wrong-key/panel.js", {})
        assert r.status == 404
        r = await request(c, "GET", "sw.js", {"Service-Worker": "script"})
        assert r.status == 404
    run_stub_gui(main, tmp_path, root=root, auth=False, save=False, dev_origin=dev, web_dir=web)

    # 10. --no-auth + --allow-command-changes: extra stderr warning and updated allowed.save.caution.
    import asyncio
    from vehicle_sil_gui import cli
    from vehicle_sil_gui.launcher import Launcher
    orig_event = asyncio.Event
    class _DoneEvent(orig_event):
        def __init__(self):
            super().__init__()
            self.set()
    args = cli.parse_args(["--no-browser", "--no-auth", "--allow-command-changes", "--root", str(root)])
    async def check_warn() -> None:
        mp = pytest.MonkeyPatch()
        try:
            mp.setattr(cli.asyncio, "Event", _DoneEvent)
            assert await cli.serve(args, root, None, Launcher(REPLAY), None) == 0
        finally:
            mp.undo()
    asyncio.run(check_warn())
    err = capsys.readouterr().err
    assert "WARNING: --no-auth" in err
    assert "WARNING: --allow-command-changes with --no-auth" in err
    assert "any local process on this computer can run any command as this user" in err

    async def check_caution(c: Client) -> None:
        status, body = await c.get("api/session", token=None)
        assert status == 200
        caution = body["allowed"]["save"]["caution"]
        assert caution["code"] == "command-changes-allowed"
        assert "any local process on this computer" in caution["message"]
    run_stub_gui(check_caution, tmp_path, root=root, auth=False, command_changes_allowed=True)

    # 11. --no-auth without --allow-command-changes still refuses new files (stamp: null).
    async def check_new_file_refused(c: Client) -> None:
        status, body = await c.post("api/config", {"file": "new.yaml", "text": "vehicle_sil_simulation: 3\n",
                                                   "stamp": None}, token=None)
        assert status == 403 and body["error"]["code"] == "commands-changed"
    run_stub_gui(check_new_file_refused, tmp_path, root=root, auth=False)


def test_no_auth_keeps_grpc_control_api_authentication_intact(tmp_path: Path, control_env: dict) -> None:
    # Disabling GUI HTTP/WS auth must NOT disable the launcher's gRPC Control Server token authentication.
    async def main(c: Client) -> None:
        ws = await c.ws(auth=False)
        await ws.until(is_synced)
        status, run = await c.post("api/run", {"file": "simulation.yaml", "start_paused": True}, token=None)
        assert status == 200 and run["run_id"]
        got = await ws.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")
        assert any(p["name"] == "Engine" for p in got[-1]["variables"]["peers"])
        # Stop the run cleanly.
        status, _ = await c.post("api/stop-session", {"run_id": run["run_id"], "instance": run["instance"],
                                                      "force": True}, token=None)
        assert status == 200
        await ws.close()
    run_stub_gui(main, tmp_path, auth=False, env=control_env)


def test_options_requires_non_empty_token_when_auth_is_enabled() -> None:
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.server import GuiServer, Options

    with pytest.raises(ValueError, match="token"):
        GuiServer(Options(root=CONFIGS, launcher=Launcher(REPLAY), port=1, token="", auth=True))
    # Allowed only when auth=False.
    srv = GuiServer(Options(root=CONFIGS, launcher=Launcher(REPLAY), port=1, token="", auth=False))
    assert srv.o.auth is False


def test_favicon_ico_responses_and_gui_starter_icon(tmp_path: Path) -> None:
    """Missing /favicon.ico returns 204 (both with --web and without a web dir), a real file returns 200,
    invalid symlinks/directories stay 404, and examples/gui_starter/index.html declares a data-URI SVG icon."""
    import asyncio
    from aiohttp.test_utils import TestClient, TestServer
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.server import GuiServer, Options

    starter_html = (Path(__file__).resolve().parents[3] / "examples" / "gui_starter" / "index.html").read_text(
        encoding="utf-8",
    )
    assert 'rel="icon"' in starter_html and "data:image/svg+xml," in starter_html

    async def probe(web_dir: Path | None) -> tuple[int, str, bytes]:
        srv = GuiServer(Options(root=CONFIGS, launcher=Launcher(REPLAY), port=1, token="t", web_dir=web_dir))
        app = srv.app()
        async with TestServer(app) as server:
            srv.hosts = {f"127.0.0.1:{server.port}"}
            srv.origins = {f"http://127.0.0.1:{server.port}"}
            async with TestClient(server) as client:
                async with client.get("/favicon.ico", headers={"Host": f"127.0.0.1:{server.port}"}) as resp:
                    return resp.status, resp.headers.get("Content-Type", ""), await resp.read()

    async def run_all() -> None:
        # 1) web_dir is None -> 204 empty
        status, _, body = await probe(None)
        assert (status, body) == (204, b"")

        # 2) web_dir without favicon.ico -> 204 empty
        web = tmp_path / "web"
        web.mkdir()
        (web / "index.html").write_text("<!doctype html><html></html>", encoding="utf-8")
        status, _, body = await probe(web)
        assert (status, body) == (204, b"")

        # 3) real favicon.ico -> 200 with icon content type
        ico_bytes = b"\x00\x00\x01\x00test"
        (web / "favicon.ico").write_bytes(ico_bytes)
        status, ctype, body = await probe(web)
        assert status == 200 and ctype in ("image/vnd.microsoft.icon", "image/x-icon") and body == ico_bytes

        # 4) symlink at favicon.ico -> 404 (POSIX)
        (web / "favicon.ico").unlink()
        if sys.platform != "win32":
            target = tmp_path / "real.ico"
            target.write_bytes(ico_bytes)
            os.symlink(target, web / "favicon.ico")
            status, _, _ = await probe(web)
            assert status == 404
            (web / "favicon.ico").unlink()

        # 5) directory at favicon.ico -> 404
        (web / "favicon.ico").mkdir()
        status, _, _ = await probe(web)
        assert status == 404

    asyncio.run(run_all())
