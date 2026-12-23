"""The client library and the parts for a screen of your own, served under vsil/ without a token: the two files of
the fixed table and nothing else, with the server's usual headers, before --web's own files, and what the server
says when they are not built."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import aiohttp
import pytest
from aiohttp.test_utils import TestServer
from conftest import CONFIGS, REPLAY, REPOSITORY, BoundTestServer

from vehicle_sil_gui import client_files
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.server import CSP, GuiServer, Options

CLIENT, ELEMENTS = "vehicle-sil-gui-client.mjs", "vehicle-sil-gui-elements.mjs"


def built(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / CLIENT).write_text("export const connect = 1;\n")
    (directory / ELEMENTS).write_text("import './vehicle-sil-gui-client.mjs';\n")
    (directory / "secret.mjs").write_text("SECRETDATA")
    return directory


async def fetch(server: TestServer, path: str, **headers) -> tuple[int, bytes, dict]:
    async with aiohttp.ClientSession() as http:
        # raw_path: the request line is sent as written (no normalization of ".." or "%2e%2e" by the client)
        url = server.make_url("/").with_path(path, encoded=True)
        async with http.get(url, headers=headers, allow_redirects=False) as r:
            return r.status, await r.read(), dict(r.headers)


def serving(client_dir: Path | None, web_dir: Path | None = None, monkeypatch=None) -> tuple[GuiServer, TestServer]:
    """The server and the test server bound atomically to 127.0.0.1:0."""
    monkeypatch.setattr(client_files, "find_dir", lambda: client_dir)
    server = GuiServer(Options(root=CONFIGS, launcher=Launcher(REPLAY), port=0, token="t", web_dir=web_dir))
    return server, BoundTestServer(server)


def test_the_two_files_are_served_without_a_token_with_the_servers_headers(tmp_path: Path, monkeypatch) -> None:
    directory = built(tmp_path / "gui-client")
    _, ts = serving(directory, monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            for name in (CLIENT, ELEMENTS):
                status, body, headers = await fetch(ts, f"/vsil/{name}")
                assert status == 200 and body == (directory / name).read_bytes(), name
                assert headers["Content-Type"] == "text/javascript; charset=utf-8"
                assert headers["Content-Security-Policy"] == CSP and headers["X-Content-Type-Options"] == "nosniff"

    asyncio.run(main())


@pytest.mark.parametrize("path", [
    "/vsil", "/vsil/", "/vsil/secret.mjs", "/vsil/missing.mjs", "/vsil/index.html",
    "/vsil/Vehicle-Sil-Gui-Client.mjs", "/vsil/VEHICLE-SIL-GUI-ELEMENTS.MJS",  # another case: another name
    "/vsil/vehicle-sil-gui-client.mjs/", "/vsil/vehicle-sil-gui-client.mjs.map", "/vsil/x/vehicle-sil-gui-client.mjs",
    "/vsil/../secret.mjs", "/vsil/%2e%2e/secret.mjs", "/vsil/..%2fsecret.mjs", "/vsil/%2e%2e%2fsecret.mjs",
    "/vsil/..\\secret.mjs", "/vsil/%5c..%5csecret.mjs", "/vsil/vehicle-sil-gui-client.mjs%00",
    "/vsil/vehicle-sil-gui-client.mjs%20", "/vsil/vehicle-sil-gui-client.mjs.", "/vsil//vehicle-sil-gui-client.mjs",
    "/vsil/%76ehicle-sil-gui-client.mjs/..", "/vsil/./secret.mjs",
])
def test_no_other_name_is_served(tmp_path: Path, monkeypatch, path: str) -> None:
    directory = built(tmp_path / "gui-client")
    _, ts = serving(directory, monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            status, body, _ = await fetch(ts, path)
            assert status == 404, (path, body[:100])
            assert b"SECRETDATA" not in body

    asyncio.run(main())


def test_the_servers_files_win_over_a_vsil_directory_of_the_screen(tmp_path: Path, monkeypatch) -> None:
    directory = built(tmp_path / "gui-client")
    web = tmp_path / "screen"
    (web / "vsil").mkdir(parents=True)
    (web / "index.html").write_text("<!doctype html>")
    (web / "vsil" / CLIENT).write_text("the screen's own copy")
    (web / "vsil" / "own.mjs").write_text("the screen's own file")
    (web / "timeline").mkdir()
    (web / "timeline" / "page.js").write_text("the screen's own timeline file")
    _, ts = serving(directory, web, monkeypatch)

    async def main() -> None:
        async with ts:
            status, body, _ = await fetch(ts, f"/vsil/{CLIENT}")
            assert status == 200 and body == (directory / CLIENT).read_bytes()
            status, _, _ = await fetch(ts, "/vsil/own.mjs")  # the directory is not the screen's to fill
            assert status == 404
            # An encoded slash does not match the route of vsil/ (aiohttp matches the path as it was sent), and
            # falls to the screen's files: the names of the server's own directories are reserved there.
            for path in (f"/vsil%2F{CLIENT}", f"/vsil%2F{ELEMENTS}", "/vsil%2Fown.mjs", "/timeline%2Fpage.js",
                         "/vsil%2f" + CLIENT):
                status, body, _ = await fetch(ts, path)
                assert status == 404 and b"the screen's own" not in body, path

    asyncio.run(main())


def test_the_host_is_checked_as_for_the_screen(tmp_path: Path, monkeypatch) -> None:
    _, ts = serving(built(tmp_path / "gui-client"), monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            status, body, _ = await fetch(ts, f"/vsil/{CLIENT}", Host="localhost:1")
            assert status == 403 and json.loads(body)["error"]["code"] == "forbidden-host"

    asyncio.run(main())


def test_a_missing_build_says_what_to_run(tmp_path: Path, monkeypatch) -> None:
    _, ts = serving(None, monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            status, body, _ = await fetch(ts, f"/vsil/{CLIENT}")
            error = json.loads(body)["error"]
            assert status == 404 and error["code"] == "not-found"
            assert "npm ci && npm run build:client" in error["message"] and "gui/web" in error["message"], error
            assert "tools archive" in error["message"]
            # where it looked is for the server's log only: this answer needs no token, and the paths name this computer
            for directory in client_files.candidates():
                assert str(directory) not in error["message"], error
                assert str(directory) in client_files.missing_message(where=True)
            assert CLIENT in error["message"] and ELEMENTS in error["message"]

    asyncio.run(main())


def test_a_missing_build_is_said_once_on_stderr_and_only_when_a_file_is_asked_for(tmp_path: Path, monkeypatch,
                                                                                  caplog) -> None:
    _, present = serving(built(tmp_path / "gui-client"), monkeypatch=monkeypatch)
    _, missing = serving(None, monkeypatch=monkeypatch)  # (last: the lookup that a request repeats finds nothing)

    async def main() -> None:
        async with missing:
            for path in ("/vsil/other.mjs", "/vsil/", "/"):  # not one of the two names: nothing to say
                await fetch(missing, path)
            assert caplog.records == []
            for _ in range(2):
                status, _, _ = await fetch(missing, f"/vsil/{CLIENT}")
                assert status == 404
            await fetch(missing, f"/vsil/{ELEMENTS}")
            assert [r.getMessage() for r in caplog.records] == [client_files.missing_message(where=True)]
        caplog.clear()
        async with present:
            for name in (CLIENT, ELEMENTS, "other.mjs"):
                await fetch(present, f"/vsil/{name}")
            assert caplog.records == []

    asyncio.run(main())


def test_a_file_that_disappears_is_a_404_that_says_how_to_build_it(tmp_path: Path, monkeypatch) -> None:
    directory = built(tmp_path / "gui-client")
    _, ts = serving(directory, monkeypatch=monkeypatch)
    (directory / ELEMENTS).unlink()

    async def main() -> None:
        async with ts:
            status, body, _ = await fetch(ts, f"/vsil/{ELEMENTS}")
            assert status == 404 and "npm ci && npm run build:client" in json.loads(body)["error"]["message"]

    asyncio.run(main())


@pytest.mark.parametrize("name", [CLIENT, ELEMENTS])
def test_the_directory_is_found_only_with_both_files(tmp_path: Path, monkeypatch, name: str) -> None:
    import vehicle_sil_gui.client_files as module
    fake = tmp_path / "vehicle_sil_gui"
    (fake / "client").mkdir(parents=True)
    for other in (CLIENT, ELEMENTS):
        if other != name:
            (fake / "client" / other).write_text("x")
    monkeypatch.setattr(module, "__file__", str(fake / "client_files.py"))
    assert module.find_dir() is None  # neither the packaged one (one file missing) nor a repository above tmp_path
    (fake / "client" / name).write_text("x")
    assert module.find_dir() == fake / "client"


def test_the_repository_is_searched_where_the_build_writes() -> None:
    packaged, built = client_files.candidates()
    assert built == REPOSITORY / "build" / "gui-client"
    script = json.loads((REPOSITORY / "gui" / "web" / "package.json").read_text(encoding="utf-8"))["scripts"][
        "build:client"]
    assert "build-client.mjs" in script and "../../build/gui-client" in script


def test_the_files_are_found_when_they_are_built_after_the_server_started(tmp_path: Path, monkeypatch) -> None:
    server, ts = serving(None, monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            assert (await fetch(ts, f"/vsil/{CLIENT}"))[0] == 404
            directory = built(tmp_path / "gui-client")
            monkeypatch.setattr(client_files, "find_dir", lambda: directory)
            status, body, _ = await fetch(ts, f"/vsil/{CLIENT}")
            assert status == 200 and body == (directory / CLIENT).read_bytes()

    asyncio.run(main())


def test_head_and_the_cache_header(tmp_path: Path, monkeypatch) -> None:
    _, ts = serving(built(tmp_path / "gui-client"), monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            async with aiohttp.ClientSession() as http:
                for method in (http.get, http.head):
                    async with method(ts.make_url(f"/vsil/{CLIENT}")) as r:
                        assert r.status == 200, method
                        # A new server must not be answered with an old library from the browser's cache.
                        assert r.headers["Cache-Control"] in ("no-cache", "no-store"), r.headers

    asyncio.run(main())


def test_optional_elements_css_and_panel_dts_are_served_with_strict_content_types(tmp_path: Path, monkeypatch) -> None:
    directory = built(tmp_path / "gui-client")
    (directory / "vehicle-sil-elements.css").write_text(":root { --vsil-ok: 1; }\n", encoding="utf-8")
    (directory / "panel.d.ts").write_text("export interface DashboardPanelProps {}\n", encoding="utf-8")
    _, ts = serving(directory, monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            for name, expected_ct in (
                ("vehicle-sil-elements.css", "text/css; charset=utf-8"),
                ("panel.d.ts", "text/plain; charset=utf-8"),
            ):
                status, body, headers = await fetch(ts, f"/vsil/{name}")
                assert status == 200 and body == (directory / name).read_bytes(), name
                assert headers["Content-Type"] == expected_ct
                assert headers["Content-Security-Policy"] == CSP and headers["X-Content-Type-Options"] == "nosniff"

    asyncio.run(main())


NEW_JS_ENTRIES = (
    "vehicle-sil-gui-ui.mjs",
    "vehicle-sil-gui-can.mjs",
    "vehicle-sil-gui-panel.mjs",
    "vehicle-sil-gui-low.mjs",
    "vehicle-sil-gui-protocol.mjs",
)


def test_new_vsil_subpath_entries_are_allowlisted_and_served(tmp_path: Path, monkeypatch) -> None:
    directory = built(tmp_path / "gui-client")
    for name in NEW_JS_ENTRIES:
        (directory / name).write_text(f"export const entry = {name!r};\n", encoding="utf-8")
        assert client_files.is_known_name(name) is True
        assert client_files.resolve_file(directory, name) == (directory.resolve() / name, client_files.JS)
        assert client_files.read_file(directory, name) == ((directory / name).read_bytes(), client_files.JS)

    _, ts = serving(directory, monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            for name in NEW_JS_ENTRIES:
                status, body, headers = await fetch(ts, f"/vsil/{name}")
                assert status == 200 and body == (directory / name).read_bytes(), name
                assert headers["Content-Type"] == client_files.JS
                assert headers["Content-Security-Policy"] == CSP and headers["X-Content-Type-Options"] == "nosniff"
            status_manifest, _, _ = await fetch(ts, f"/vsil/{client_files.MANIFEST_NAME}")
            assert status_manifest == 404

    asyncio.run(main())


def test_chunk_resolution_manifest_gate_and_security_rejections(tmp_path: Path, monkeypatch) -> None:
    directory = built(tmp_path / "gui-client")
    chunks_dir = directory / "chunks"
    chunks_dir.mkdir()
    valid_a = "chunks/chunk-AbCdEf12.mjs"
    valid_b = "chunks/chunk-0123456789_a-bCd.mjs"
    unlisted = "chunks/chunk-UNLISTED1.mjs"
    (directory / valid_a).write_text("export const a = 1;\n", encoding="utf-8")
    (directory / valid_b).write_text("export const b = 2;\n", encoding="utf-8")
    (directory / unlisted).write_text("export const stale = 1;\n", encoding="utf-8")
    (directory / client_files.MANIFEST_NAME).write_text(
        json.dumps({"chunks": [valid_a, valid_b, "../escape.mjs", "chunks/bad.mjs", 123]}),
        encoding="utf-8",
    )

    # 1. Manifest-registered chunks pass all 3 gates with strict JS content type
    for chunk_name in (valid_a, valid_b):
        assert client_files.is_known_name(chunk_name) is True
        resolved = client_files.resolve_file(directory, chunk_name)
        assert resolved == (directory.resolve() / chunk_name, client_files.JS)
        assert client_files.read_file(directory, chunk_name) == ((directory / chunk_name).read_bytes(), client_files.JS)

    # 2. Manifest file itself is never exposed; unlisted/bad-pattern/traversal names are rejected
    assert client_files.is_known_name(client_files.MANIFEST_NAME) is False
    assert client_files.resolve_file(directory, client_files.MANIFEST_NAME) is None
    assert client_files.read_file(directory, client_files.MANIFEST_NAME) is None
    assert client_files.resolve_file(directory, unlisted) is None
    assert client_files.read_file(directory, unlisted) is None

    for bad_name in (
        "",
        "secret.mjs",
        "chunks/chunk-short.mjs",
        f"chunks/chunk-{'a' * 17}.mjs",
        "chunks/other-AbCdEf12.mjs",
        "chunks/sub/chunk-AbCdEf12.mjs",
        "CHUNKS/chunk-AbCdEf12.mjs",
        "chunks\\chunk-AbCdEf12.mjs",
        "chunks/chunk-AbCdEf12.mjs\n",
        "chunks/chunk-AbCdEf12.mjs\x00",
        "../chunks/chunk-AbCdEf12.mjs",
        "chunks/../secret.mjs",
        "chunks/../../etc/passwd",
    ):
        assert client_files.is_known_name(bad_name) is False, bad_name
        assert client_files.resolve_file(directory, bad_name) is None, bad_name
        assert client_files.read_file(directory, bad_name) is None, bad_name

    # 3. Malformed or missing manifest fails closed (empty set)
    manifest_path = directory / client_files.MANIFEST_NAME
    saved_manifest = manifest_path.read_text(encoding="utf-8")
    for bad_manifest in (
        "{not json",
        "[]",
        json.dumps({"chunks": "chunks/chunk-AbCdEf12.mjs"}),
        ("[" * 100_000) + ("]" * 100_000),
    ):
        manifest_path.write_text(bad_manifest, encoding="utf-8")
        assert client_files.read_manifest_chunks(directory) == frozenset()
        assert client_files.resolve_file(directory, valid_a) is None
    with monkeypatch.context() as mp:
        def _raise_recursion(_text: str) -> object:
            raise RecursionError("nested manifest")

        mp.setattr(client_files.json, "loads", _raise_recursion)
        manifest_path.write_text(saved_manifest, encoding="utf-8")
        assert client_files.read_manifest_chunks(directory) == frozenset()
        assert client_files.resolve_file(directory, valid_a) is None
    manifest_path.unlink()
    assert client_files.read_manifest_chunks(directory) == frozenset()
    assert client_files.resolve_file(directory, valid_a) is None
    manifest_path.write_text(saved_manifest, encoding="utf-8")

    # 4. Size limit (> MAX_FILE_BYTES) rejected for chunks, FILES entries, and manifest
    monkeypatch.setattr(client_files, "MAX_FILE_BYTES", 32)
    oversized_chunk = "chunks/chunk-OVERSIZE.mjs"
    (directory / oversized_chunk).write_text("x" * 33, encoding="utf-8")
    oversized_entry = "vehicle-sil-gui-panel.mjs"
    (directory / oversized_entry).write_text("y" * 33, encoding="utf-8")
    manifest_path.write_text(json.dumps({"chunks": [oversized_chunk]}), encoding="utf-8")
    assert client_files.resolve_file(directory, oversized_chunk) is None
    assert client_files.read_file(directory, oversized_chunk) is None
    assert client_files.resolve_file(directory, oversized_entry) is None
    assert client_files.read_file(directory, oversized_entry) is None
    manifest_path.write_text(json.dumps({"chunks": [valid_a, valid_b, "chunks/chunk-PADDING1.mjs"]}), encoding="utf-8")
    assert len(manifest_path.read_bytes()) > 32
    assert client_files.read_manifest_chunks(directory) == frozenset()
    assert client_files.resolve_file(directory, valid_a) is None
    monkeypatch.undo()
    manifest_path.write_text(saved_manifest, encoding="utf-8")

    # 5. Symlinks rejected for chunk files, FILES entries, chunks/ directory, and manifest
    sym_chunk = "chunks/chunk-SYMLINK1.mjs"
    try:
        (directory / sym_chunk).symlink_to(directory / valid_a)
    except OSError:
        return  # Windows without symlink privilege (WinError 1314)
    sym_entry = "vehicle-sil-gui-panel.mjs"
    (directory / sym_entry).unlink(missing_ok=True)
    (directory / sym_entry).symlink_to(directory / CLIENT)
    manifest_path.write_text(json.dumps({"chunks": [valid_a, sym_chunk]}), encoding="utf-8")
    assert client_files.resolve_file(directory, sym_chunk) is None
    assert client_files.read_file(directory, sym_chunk) is None
    assert client_files.resolve_file(directory, sym_entry) is None
    assert client_files.read_file(directory, sym_entry) is None

    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "chunks").mkdir()
    (outside / valid_a).write_text("export const leak = 1;\n", encoding="utf-8")
    real_manifest = outside / client_files.MANIFEST_NAME
    real_manifest.write_text(json.dumps({"chunks": [valid_a]}), encoding="utf-8")

    # Symlink manifest fails closed
    manifest_path.unlink()
    manifest_path.symlink_to(real_manifest)
    assert client_files.read_manifest_chunks(directory) == frozenset()
    assert client_files.resolve_file(directory, valid_a) is None
    manifest_path.unlink()
    manifest_path.write_text(saved_manifest, encoding="utf-8")

    # Symlink chunks directory rejected
    import shutil
    shutil.rmtree(chunks_dir)
    chunks_dir.symlink_to(outside / "chunks")
    assert client_files.resolve_file(directory, valid_a) is None
    assert client_files.read_file(directory, valid_a) is None


def test_http_vsil_chunk_serving_and_security_rejections(tmp_path: Path, monkeypatch, caplog) -> None:
    import shutil

    directory = built(tmp_path / "gui-client")
    chunks_dir = directory / "chunks"
    chunks_dir.mkdir()
    registered = "chunks/chunk-AbCdEf12.mjs"
    unlisted = "chunks/chunk-UNLISTED1.mjs"
    sym_chunk = "chunks/chunk-SYMLINK1.mjs"
    (directory / registered).write_text("export const shared = 42;\n", encoding="utf-8")
    (directory / unlisted).write_text("export const stale = 0;\n", encoding="utf-8")
    has_symlinks = True
    try:
        (directory / sym_chunk).symlink_to(directory / registered)
    except OSError:
        has_symlinks = False  # Windows without symlink privilege (WinError 1314)
    (directory / client_files.MANIFEST_NAME).write_text(
        json.dumps({"chunks": [registered, *([sym_chunk] if has_symlinks else [])]}),
        encoding="utf-8",
    )

    _, ts = serving(directory, monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            for req_path in (f"/vsil/{registered}", f"/vsil/{registered}?v=1"):
                status, body, headers = await fetch(ts, req_path)
                assert status == 200, (req_path, body[:100])
                assert body == (directory / registered).read_bytes()
                assert headers["Content-Type"] == "text/javascript; charset=utf-8"
                assert headers["Content-Security-Policy"] == CSP
                assert headers["X-Content-Type-Options"] == "nosniff"

            denied_paths = [
                f"/vsil/{unlisted}",
                f"/vsil/{client_files.MANIFEST_NAME}",
                "/vsil/chunks/../secret.mjs",
                "/vsil/chunks/%2e%2e/secret.mjs",
                "/vsil/chunks/..%2fsecret.mjs",
                "/vsil/chunks%2Fchunk-AbCdEf12.mjs",
                "/vsil/chunks/chunk-short.mjs",
                "/vsil/chunks/sub/chunk-AbCdEf12.mjs",
                "/vsil/chunks/chunk-AbCdEf12.mjs%00",
            ]
            if has_symlinks:
                denied_paths.append(f"/vsil/{sym_chunk}")
            for denied_path in denied_paths:
                status, body, _ = await fetch(ts, denied_path)
                assert status == 404, (denied_path, body[:120])
                assert b"SECRETDATA" not in body
                assert b"stale = 0" not in body

            assert caplog.records == []

            if has_symlinks:
                outside = tmp_path / "outside-chunks"
                outside.mkdir()
                (outside / "chunk-AbCdEf12.mjs").write_text("export const leak = 1;\n", encoding="utf-8")
                shutil.rmtree(chunks_dir)
                chunks_dir.symlink_to(outside)
                status, body, _ = await fetch(ts, f"/vsil/{registered}")
                assert status == 404
                assert b"leak = 1" not in body

    asyncio.run(main())


def test_stale_chunk_load_failure_surfaces_recovery_and_recovers_after_rebuild(
    tmp_path: Path, monkeypatch, caplog
) -> None:
    """When a stale entrypoint requests a chunk from a different generation, HTTP 404 surfaces the rebuild/unpack
    recovery procedure without disclosing local paths or spamming stderr, and rebuilding serves the new chunk."""
    directory = built(tmp_path / "gui-client")
    chunks_dir = directory / "chunks"
    chunks_dir.mkdir()
    current = "chunks/chunk-AbCdEf12.mjs"
    (directory / current).write_text("export const v = 1;\n", encoding="utf-8")
    (directory / client_files.MANIFEST_NAME).write_text(
        json.dumps({"chunks": [current]}),
        encoding="utf-8",
    )
    _, ts = serving(directory, monkeypatch=monkeypatch)

    async def main() -> None:
        async with ts:
            stale_status, stale_body, _ = await fetch(ts, "/vsil/chunks/chunk-OLDGEN01.mjs")
            assert stale_status == 404
            stale_msg = json.loads(stale_body)["error"]["message"]
            assert "npm --prefix gui/web run build" in stale_msg
            assert "npm ci && npm run build:client" in stale_msg
            assert "tools archive" in stale_msg
            assert str(directory) not in stale_msg
            # Internal manifest stays HTTP 404 and unregistered chunks do not spam server logs.
            assert (await fetch(ts, f"/vsil/{client_files.MANIFEST_NAME}"))[0] == 404
            assert caplog.records == []

            regenerated = "chunks/chunk-NEWGEN01.mjs"
            (directory / regenerated).write_text("export const fresh = 99;\n", encoding="utf-8")
            (directory / client_files.MANIFEST_NAME).write_text(
                json.dumps({"chunks": [current, regenerated]}),
                encoding="utf-8",
            )
            regen_status, regen_body, _ = await fetch(ts, f"/vsil/{regenerated}")
            assert regen_status == 200 and regen_body == (directory / regenerated).read_bytes()

    asyncio.run(main())


def test_real_built_vsil_serving_and_external_zero_build_client_folder_copy(
    tmp_path: Path, monkeypatch
) -> None:
    """Builds the real common-chunk client outputs, verifies real GuiServer /vsil/ serving (7 .mjs + CSS +
    panel.d.ts + registered chunks -> 200; manifest + unregistered chunk -> 404), then copies ONLY `client/`
    into an empty external temp dir outside the repo (zero node_modules) and verifies zero-build relative
    ESM imports from Node.js. Browser Chromium verification lives in gui/web/e2e/external-client-copy.spec.ts."""
    import shutil
    import subprocess
    import tempfile

    node = shutil.which("node")
    esbuild_dir = REPOSITORY / "gui" / "web" / "node_modules" / "esbuild"
    if not node or not esbuild_dir.exists():
        pytest.skip("requires node and gui/web/node_modules (esbuild)")

    # 1. Run the real common-chunk builder into an isolated build output directory.
    built_dir = tmp_path / "built-gui-client"
    build_res = subprocess.run(
        [node, str(REPOSITORY / "gui" / "client" / "build-client.mjs"), str(built_dir)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        stdin=subprocess.DEVNULL,
        timeout=60,
    )
    assert build_res.returncode == 0, build_res.stdout + build_res.stderr

    manifest = json.loads((built_dir / client_files.MANIFEST_NAME).read_text(encoding="utf-8"))
    chunks = manifest["chunks"]
    assert isinstance(chunks, list) and len(chunks) >= 1
    assert chunks == sorted(set(chunks))

    # 2. Verify real GuiServer /vsil/ serves all 7 .mjs, CSS, panel.d.ts, and registered chunks (200),
    #    while rejecting vsil-manifest.json and unregistered chunks (404).
    _, ts = serving(built_dir, monkeypatch=monkeypatch)

    async def check_vsil() -> None:
        async with ts:
            for name, expected_ct in client_files.FILES.items():
                status, body, headers = await fetch(ts, f"/vsil/{name}")
                assert status == 200, (name, body[:120])
                assert body == (built_dir / name).read_bytes(), name
                assert headers["Content-Type"] == expected_ct, name
                assert headers["Content-Security-Policy"] == CSP
                assert headers["X-Content-Type-Options"] == "nosniff"
            for chunk_rel in chunks:
                status, body, headers = await fetch(ts, f"/vsil/{chunk_rel}")
                assert status == 200, (chunk_rel, body[:120])
                assert body == (built_dir / chunk_rel).read_bytes(), chunk_rel
                assert headers["Content-Type"] == client_files.JS, chunk_rel
            for denied in (f"/vsil/{client_files.MANIFEST_NAME}", "/vsil/chunks/chunk-deadbeef.mjs"):
                status, _, _ = await fetch(ts, denied)
                assert status == 404, denied

    asyncio.run(check_vsil())

    # 3. Copy ONLY the public `client/` folder (7 .mjs, chunks/, CSS, panel.d.ts) into an empty external
    #    temp dir outside the repository (zero node_modules, zero repo files).
    ext_root = Path(tempfile.mkdtemp(prefix="vsil-ext-zero-build-"))
    try:
        ext_client = ext_root / "client"
        ext_client.mkdir()
        for name in client_files.FILES:
            shutil.copy2(built_dir / name, ext_client / name)
        (ext_client / "chunks").mkdir()
        for chunk_rel in chunks:
            shutil.copy2(built_dir / chunk_rel, ext_client / chunk_rel)

        # (a) External Node.js zero-build .mjs script next to client/
        node_script = ext_root / "external-check.mjs"
        node_script.write_text(
            "import * as root from './client/vehicle-sil-gui-client.mjs';\n"
            "import { connect, createFront, ActionError } from './client/vehicle-sil-gui-client.mjs';\n"
            "import * as ui from './client/vehicle-sil-gui-ui.mjs';\n"
            "import * as can from './client/vehicle-sil-gui-can.mjs';\n"
            "import * as low from './client/vehicle-sil-gui-low.mjs';\n"
            "import * as proto from './client/vehicle-sil-gui-protocol.mjs';\n"
            "import * as panel from './client/vehicle-sil-gui-panel.mjs';\n"
            "const rootKeys = Object.keys(root).sort();\n"
            "if (JSON.stringify(rootKeys) !== JSON.stringify(['ActionError', 'connect', 'createFront', 'until', 'watch'])) {\n"
            "  throw new Error('unexpected root exports: ' + JSON.stringify(rootKeys));\n"
            "}\n"
            "if (ActionError !== low.ActionError) throw new Error('ActionError mismatch');\n"
            "const f = createFront({ baseUrl: 'http://127.0.0.1:1/', autoConnect: false });\n"
            "try {\n"
            "  if ('low' in f || f.low !== undefined) throw new Error('front.low present');\n"
            "  const c = low.getLowClient(f);\n"
            "  if (!c || typeof c.connect !== 'function') throw new Error('getLowClient failed');\n"
            "} finally {\n"
            "  f.close();\n"
            "}\n"
            "if (typeof connect !== 'function' || typeof ui.createWaveforms !== 'function' ||\n"
            "    typeof can.createCanQueryController !== 'function' || typeof can.exportCan !== 'function' ||\n"
            "    typeof proto.readAppInfo !== 'function' || typeof panel.definePanel !== 'function') {\n"
            "  throw new Error('missing subpath export');\n"
            "}\n"
            "console.log('NODE_ZERO_BUILD_OK');\n",
            encoding="utf-8",
        )
        node_res = subprocess.run(
            [node, str(node_script)],
            cwd=ext_root,
            capture_output=True,
            text=True,
            encoding="utf-8",
            stdin=subprocess.DEVNULL,
            timeout=30,
        )
        assert node_res.returncode == 0, node_res.stdout + node_res.stderr
        assert node_res.stdout.strip() == "NODE_ZERO_BUILD_OK", node_res.stdout
    finally:
        shutil.rmtree(ext_root, ignore_errors=True)
