"""Saving the text of a configuration file (POST api/config, config_save.py): which files may be written, the launcher's
check of the text (whether it runs the same commands as the saved file) that decides it, the stamp, and the replacement
of the file; and the options --no-save and --allow-command-changes with `allowed.save`.

The launcher is text_launcher.py: the check of a text to save is made up from marks in the text (its module text says
which). The real launcher's part is test_real_text_check.py."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import sys
from pathlib import Path

import pytest
from conftest import CONFIGS, Client, run_stub_gui
from vehicle_sil_gui.config_save import (TEMP_PREFIX, check_text, check_unchanged, decide, existing_file, new_file,
                                         replace_file, save_request, variants_to_check)
from vehicle_sil_gui.launcher import InvalidRequest
from vehicle_sil_gui.paths import MAX_DEPTH, ConfigFile, ConfigRoot, PathRejected
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.config_service import MAX_TEXT

TEXT_LAUNCHER = Path(__file__).resolve().parent / "text_launcher.py"
POSIX = sys.platform != "win32"
FILE = "simulation.yaml"
ROOT_USER = POSIX and hasattr(os, "geteuid") and os.geteuid() == 0


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@pytest.fixture
def root(tmp_path: Path) -> Path:
    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)
    return root


def log_of(path: Path) -> list[dict]:
    if not path.exists():
        return []
    entries = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    return [e for e in entries if e["argv"][:1] == ["check"]]


def serve(tmp_path: Path, root: Path, *, save: bool = True, command_changes_allowed: bool = False,
          replay_mistakes: bool = False):
    log = tmp_path / "text-launcher.jsonl"
    def run(main):
        return run_stub_gui(main, tmp_path, root=root, launcher=TEXT_LAUNCHER,
                            env={"TEXT_LAUNCHER_LOG": str(log)}, save=save,
                            command_changes_allowed=command_changes_allowed,
                            replay_mistakes=replay_mistakes)
    return run, log


def refused(status: int, reply: dict, expected: tuple[int, str]) -> str:
    assert (status, reply["error"]["code"]) == expected, reply
    return reply["error"]["message"]


def leftovers(directory: Path) -> list[str]:
    return sorted(p.name for p in directory.iterdir() if p.name.startswith(TEMP_PREFIX))


# ------------------------------------------------------------ the pure parts


def test_what_a_body_may_hold() -> None:
    assert save_request({"file": "a.yaml", "text": "é\r\n", "stamp": None}, 10) == ("a.yaml", "é\r\n".encode(), None)
    stamp = "0" * 64
    assert save_request({"file": "a.yaml", "text": "", "stamp": stamp}, 10)[2] == stamp
    for body in ({"file": "a.yaml", "text": "x"},  # stamp is required (null for a new file)
                 {"file": "a.yaml", "text": "x", "stamp": "A" * 64},
                 {"file": "a.yaml", "text": "x", "stamp": "0" * 63},
                 {"file": "a.yaml", "text": "x", "stamp": 5},
                 {"file": "a.yaml", "text": None, "stamp": None},
                 {"file": "a.yaml", "stamp": None},
                 {"file": "a.yaml", "text": "\ud800", "stamp": None},
                 {"file": "a.yaml", "text": "x", "stamp": None, "variant": "v"}):
        with pytest.raises(InvalidRequest) as e:
            save_request(body, 10)
        assert e.value.code == "invalid-field", body
    with pytest.raises(Refused) as e:
        save_request({"file": "a.yaml", "text": "x" * 11, "stamp": None}, 10)
    assert (e.value.status, e.value.code) == (413, "text-too-large")


def check(result: str = "passed", commands: object = "same", *notes: tuple[str, str]) -> dict:
    findings = [{"severity": "note", "code": code, "message": message} for code, message in notes]
    if result != "passed":
        findings.insert(0, {"severity": "error", "code": "syntax", "message": "line 3: a tab"})
    return {"result": result, "commands": commands, "findings": findings}


def test_variants_to_check() -> None:
    assert variants_to_check({"result": "usage", "variants": ["small", "big"]}) == ["small", "big"]
    assert variants_to_check({"result": "usage", "variants": ["only"]}) == ["only"]
    for bad in (
        {"result": "passed", "variants": ["small"]},
        {"result": "failed", "variants": ["small"]},
        {"result": "unreadable", "variants": ["small"]},
        {"result": "usage"},
        {"result": "usage", "variants": None},
        {"result": "usage", "variants": []},
        {"result": "usage", "variants": "small"},
        {"result": "usage", "variants": ["small", "small"]},
        {"result": "usage", "variants": ["small", ""]},
        {"result": "usage", "variants": ["small", 123]},
        {"result": "usage", "variants": [None]},
    ):
        assert variants_to_check(bad) is None, bad


def test_the_decision_is_the_launcher_s_commands() -> None:
    decide("a.yaml", check("passed", "same"), False)
    decide("a.yaml", check("failed", "same"), False)  # "same" does not depend on the result
    for commands in ("changed", "not_compared", None, "other"):
        decide("a.yaml", check("passed", commands), True)
        with pytest.raises(Refused) as e:
            decide("a.yaml", check("passed", commands, ("commands-changed", "the commands differ")), False)
        assert (e.value.status, e.value.code) == (403, "commands-changed")
        assert e.value.args[0].startswith("the GUI server saves only an edit that keeps the commands that run (the "
                                          "commands differ): make this edit in a text editor")
        assert e.value.detail["commands"] == commands
    with pytest.raises(Refused) as e:
        decide("a.yaml", check("passed", None), False)
    assert "(commands is null)" in str(e.value) and "--allow-command-changes" in str(e.value)
    # What the launcher cannot read is never saved, whatever the options
    for result in ("unreadable", "usage"):
        for allowed in (False, True):
            with pytest.raises(Refused) as e:
                decide("a.yaml", check(result, None), allowed)
            assert (e.value.status, e.value.code) == (422, "config-unreadable")
            assert "(line 3: a tab)" in str(e.value) and e.value.detail["result"] == result


def test_where_a_new_file_may_be_made(tmp_path: Path) -> None:
    (tmp_path / "sub" / "scenarios").mkdir(parents=True)
    (tmp_path / ".hidden").mkdir()
    (tmp_path / "taken.yaml").write_text("x", encoding="utf-8")
    deep = tmp_path.joinpath(*[f"d{n}" for n in range(MAX_DEPTH + 1)])
    deep.mkdir(parents=True)
    root = ConfigRoot(tmp_path)
    made = new_file(root, "sub/new.yaml")
    assert made == ConfigFile("sub/new.yaml", tmp_path.resolve() / "sub" / "new.yaml")
    assert new_file(root, "/".join(f"d{n}" for n in range(MAX_DEPTH)) + "/a.yml").relative.endswith("/a.yml")
    for relative, code in (("new.json", "not-a-configuration"), ("sim.dashboard.yaml", "not-a-configuration"),
                           ("SIM.Dashboard.YAML", "not-a-configuration"), (".new.yaml", "not-a-configuration"),
                           (".hidden/new.yaml", "not-a-configuration"),
                           ("sub/scenarios/new.yaml", "not-a-configuration"),
                           ("/".join(f"d{n}" for n in range(MAX_DEPTH + 1)) + "/a.yaml", "not-a-configuration"),
                           ("missing/new.yaml", "file-not-found"), ("taken.yaml/new.yaml", "file-not-found"),
                           ("../new.yaml", "outside-root"), ("", "invalid-path"), (5, "invalid-path")):
        with pytest.raises(PathRejected) as e:
            new_file(root, relative)
        assert e.value.code == code, (relative, str(e.value))
    with pytest.raises(Refused) as e:
        new_file(root, "taken.yaml")
    assert (e.value.status, e.value.code) == (409, "config-changed")


@pytest.mark.skipif(not POSIX, reason="symbolic links (POSIX)")
def test_where_an_existing_file_may_be_saved(tmp_path: Path) -> None:
    """The same places as for a new file: what GET api/config reads is not enough (a dashboard file or a scenario file
    can have the marker in a comment)."""
    marked = b"vehicle_sil_simulation: 3\n"
    deep = "/".join(f"d{n}" for n in range(MAX_DEPTH + 1))
    names = ("sim.yaml", "sim.dashboard.yaml", "sub/scenarios/s.yaml", f"{deep}/a.yaml",
             "/".join(f"d{n}" for n in range(MAX_DEPTH)) + "/ok.yaml")
    for name in names:
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_bytes(marked)
    root = ConfigRoot(tmp_path)
    assert existing_file(root, "sim.yaml") == ConfigFile("sim.yaml", tmp_path.resolve() / "sim.yaml")
    assert existing_file(root, names[-1]).relative == names[-1]
    for name in names[1:-1]:
        with pytest.raises(PathRejected) as e:
            existing_file(root, name)
        assert e.value.code == "not-a-configuration", name


def test_the_text_stays_readable() -> None:
    check_text("a.yaml", b"vehicle_sil_simulation: 3\n")
    for data, said in ((b"vehicle_sil_simulation: 3\n\0", "a NUL character at byte 26"),
                       (b"key: 1\n", "has no vehicle_sil_simulation in its first 4096 bytes")):
        with pytest.raises(Refused) as e:
            check_text("a.yaml", data)
        assert (e.value.status, e.value.code) == (422, "config-unreadable") and said in str(e.value)


def test_a_new_file_through_links(tmp_path: Path) -> None:
    outside, base = tmp_path / "outside", tmp_path / "root"
    outside.mkdir()
    (base / ".private").mkdir(parents=True)
    (base / "real").mkdir()
    (base / "out").symlink_to(outside)
    (base / "inner").symlink_to(base / ".private")
    (base / "alias").symlink_to(base / "real")
    (base / "dangling.yaml").symlink_to(base / "nowhere.yaml")
    (base / "real" / "sim.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    (base / "link.yaml").symlink_to(base / "real" / "sim.yaml")
    root = ConfigRoot(base)
    assert new_file(root, "real/new.yaml").absolute == base.resolve() / "real" / "new.yaml"
    # A file that is a link is listed, and its file is written; a linked directory is not entered by the listing
    assert existing_file(root, "link.yaml").absolute == base.resolve() / "real" / "sim.yaml"
    with pytest.raises(PathRejected) as e:
        existing_file(root, "alias/sim.yaml")
    assert e.value.code == "not-a-configuration" and "linked directory" in str(e.value)
    for relative, code in (("out/new.yaml", "outside-root"), ("inner/new.yaml", "not-a-configuration"),
                           ("alias/new.yaml", "not-a-configuration")):
        with pytest.raises(PathRejected) as e:
            new_file(root, relative)
        assert e.value.code == code, relative
    with pytest.raises(Refused):  # a link, even one that leads nowhere, is a file that is there
        new_file(root, "dangling.yaml")


def test_the_file_is_replaced_as_bytes_keeping_its_mode(tmp_path: Path) -> None:
    target = tmp_path / "sim.yaml"
    target.write_bytes(b"old\n")
    target.chmod(0o640)
    data = "﻿vehicle_sil_simulation: 3\r\n# 日本語\r\nno end".encode()
    replace_file(target, data)
    assert target.read_bytes() == data and leftovers(tmp_path) == []
    if POSIX:
        assert stat.S_IMODE(target.stat().st_mode) == 0o640
    new = tmp_path / "new.yaml"
    replace_file(new, b"vehicle_sil_simulation: 3\n")
    assert new.read_bytes() == b"vehicle_sil_simulation: 3\n"
    if POSIX:  # a new file has this user's default mode (the umask applies), not the 0600 of a temporary file
        umask = os.umask(0)
        os.umask(umask)
        assert stat.S_IMODE(new.stat().st_mode) == 0o666 & ~umask


@pytest.mark.skipif(not POSIX or ROOT_USER, reason="modes that this user cannot write (POSIX, not root)")
def test_a_file_that_cannot_be_replaced_leaves_nothing(tmp_path: Path) -> None:
    target = tmp_path / "sim.yaml"
    target.write_bytes(b"old\n")
    target.chmod(0o444)  # read-only: not replaced, as on Windows
    with pytest.raises(PermissionError):
        replace_file(target, b"new\n")
    assert target.read_bytes() == b"old\n" and leftovers(tmp_path) == []
    target.chmod(0o644)
    tmp_path.chmod(0o555)  # the directory: no file can be made next to it
    try:
        with pytest.raises(PermissionError):
            replace_file(target, b"new\n")
    finally:
        tmp_path.chmod(0o755)
    assert target.read_bytes() == b"old\n" and leftovers(tmp_path) == []


def test_a_new_file_does_not_replace_one_made_meanwhile(tmp_path: Path) -> None:
    target = tmp_path / "new.yaml"
    replace_file(target, b"mine\n", new=True)
    assert target.read_bytes() == b"mine\n" and leftovers(tmp_path) == []
    with pytest.raises(FileExistsError):  # another program made it after the checks
        replace_file(target, b"again\n", new=True)
    assert target.read_bytes() == b"mine\n" and leftovers(tmp_path) == []


def test_unchanged_compares_the_bytes(tmp_path: Path) -> None:
    target = tmp_path / "sim.yaml"
    target.write_bytes(b"a\r\n")
    config = ConfigFile("sim.yaml", target)
    check_unchanged(config, sha(b"a\r\n"), 10)
    for stamp in (sha(b"a\n"), None):
        with pytest.raises(Refused) as e:
            check_unchanged(config, stamp, 10)
        assert e.value.code == "config-changed"
    check_unchanged(ConfigFile("new.yaml", tmp_path / "new.yaml"), None, 10)


# ------------------------------------------------------------ POST api/config


def test_an_edit_that_keeps_the_commands_is_saved(tmp_path: Path, root: Path) -> None:
    saved = (root / FILE).read_bytes()
    server, log = serve(tmp_path, root)

    async def main(c: Client) -> None:
        status, reply = await c.get(f"api/config?file={FILE}")
        assert status == 200, reply
        text = "﻿" + reply["text"].replace("\n", "\r\n") + "# 編集した\r\nno line end"
        status, reply = await c.post("api/config", {"file": FILE, "text": text, "stamp": sha(saved)})
        assert status == 200, reply
        assert reply == {"file": FILE, "stamp": sha(text.encode())}
        assert (root / FILE).read_bytes() == text.encode()  # as sent: the BOM and the line ends too
        assert leftovers(root) == []
        (checked,) = log_of(log)
        assert checked["argv"][:5] == ["check", "--json", "--text-from-stdin", "--descriptions",
                                       checked["argv"][4]]
        assert checked["argv"][-4:] == ["--compare-commands", FILE, "--", FILE]
        assert (checked["stdin"], checked["request"]) == (text, {"vehicle_sil_run_request": 1})
        # Read again, it is the text that was saved, with the stamp that the save answered
        status, reply = await c.get(f"api/config?file={FILE}")
        assert (status, reply["text"], reply["stamp"]) == (200, text, sha(text.encode()))
        # The old stamp is no longer the file's
        refused(*await c.post("api/config", {"file": FILE, "text": text, "stamp": sha(saved)}),
                (409, "config-changed"))

    server(main)


def test_an_edit_that_changes_the_commands_is_refused_by_default(tmp_path: Path, root: Path) -> None:
    saved = (root / FILE).read_bytes()
    server, log = serve(tmp_path, root)

    async def main(c: Client) -> None:
        for mark, commands in (("changed", "changed"), ("not compared", "not_compared"), ("null", None)):
            text = saved.decode() + f"# stand-in: commands {mark}\n"
            status, reply = await c.post("api/config", {"file": FILE, "text": text, "stamp": sha(saved)})
            message = refused(status, reply, (403, "commands-changed"))
            assert reply["error"]["detail"]["commands"] == commands
            if commands == "changed":
                assert message.startswith("the GUI server saves only an edit that keeps the commands that run (the "
                                          f"commands that run differ from {FILE}: participant 'Engine': command "
                                          "differs): ")
            assert message.endswith("make this edit in a text editor, or start the GUI with "
                                    "--allow-command-changes")
        # A text that the launcher cannot read
        text = saved.decode() + "# stand-in: unreadable text\n"
        status, reply = await c.post("api/config", {"file": FILE, "text": text, "stamp": sha(saved)})
        assert "stand-in: unreadable" in refused(status, reply, (422, "config-unreadable"))
        assert (root / FILE).read_bytes() == saved and leftovers(root) == []
        # A new file is refused before anything is checked: there is nothing to compare it with
        message = refused(*await c.post("api/config", {"file": "new.yaml", "text": saved.decode(), "stamp": None}),
                          (403, "commands-changed"))
        assert message.startswith("new.yaml would be a new file (stamp is null)")
        assert not (root / "new.yaml").exists() and len(log_of(log)) == 4

    server(main)


def test_with_command_changes_allowed(tmp_path: Path, root: Path, capsys: pytest.CaptureFixture[str]) -> None:
    saved = (root / FILE).read_bytes()
    server, log = serve(tmp_path, root, command_changes_allowed=True)

    async def main(c: Client) -> None:
        text = saved.decode() + "# stand-in: commands changed\n"
        status, reply = await c.post("api/config", {"file": FILE, "text": text, "stamp": sha(saved)})
        assert status == 200 and (root / FILE).read_text(encoding="utf-8") == text, reply
        # Still never what the launcher cannot read
        bad = text + "# stand-in: unreadable text\n"
        refused(*await c.post("api/config", {"file": FILE, "text": bad, "stamp": sha(text.encode())}),
                (422, "config-unreadable"))
        # A new file: checked with nothing to compare, and made
        status, reply = await c.post("api/config", {"file": "sub/new.yaml", "text": text, "stamp": None})
        assert status == 404 and reply["error"]["code"] == "file-not-found", reply  # its directory is missing
        (root / "sub").mkdir()
        status, reply = await c.post("api/config", {"file": "sub/new.yaml", "text": text, "stamp": None})
        assert status == 200 and reply == {"file": "sub/new.yaml", "stamp": sha(text.encode())}, reply
        assert (root / "sub" / "new.yaml").read_text(encoding="utf-8") == text
        assert "--compare-commands" not in log_of(log)[-1]["argv"]
        assert log_of(log)[-1]["argv"][-2:] == ["--", "sub/new.yaml"]
        # Made once: it is there now
        refused(*await c.post("api/config", {"file": "sub/new.yaml", "text": text, "stamp": None}),
                (409, "config-changed"))
        for name in ("sim.dashboard.yaml", "scenarios/new.yaml", ".new.yaml"):
            refused(*await c.post("api/config", {"file": name, "text": text, "stamp": None}),
                    (400, "not-a-configuration"))
        # A text that is not a simulation configuration is not written as one
        message = refused(*await c.post("api/config", {"file": "other.yaml", "text": "key: 1\n", "stamp": None}),
                          (422, "config-unreadable"))
        assert "has no vehicle_sil_simulation in its first 4096 bytes" in message
        assert not (root / "other.yaml").exists()
        status, reply = await c.get("api/app")
        assert status == 200

    server(main)
    # Verify CLI startup warning for --allow-command-changes without spawning a subprocess.
    import asyncio
    from vehicle_sil_gui import cli
    from vehicle_sil_gui.launcher import Launcher
    orig_event = asyncio.Event
    class _DoneEvent(orig_event):
        def __init__(self):
            super().__init__()
            self.set()
    args = cli.parse_args(["--no-browser", "--allow-command-changes", "--root", str(root)])
    async def check_warning() -> None:
        mp = pytest.MonkeyPatch()
        try:
            mp.setattr(cli.asyncio, "Event", _DoneEvent)
            assert await cli.serve(args, root, None, Launcher(TEXT_LAUNCHER), None) == 0
        finally:
            mp.undo()
    asyncio.run(check_warning())
    assert "--allow-command-changes: the screen can save edits that change the commands" in capsys.readouterr().err


def test_files_that_are_not_saved(tmp_path: Path, root: Path) -> None:
    files = {"other.yaml": b"key: 1\n", ".hidden/x.yaml": b"vehicle_sil_simulation: 3\n",
             "notes.txt": b"vehicle_sil_simulation: 3\n",
             "sim.dashboard.yaml": b"# vehicle_sil_simulation: 3\npanels: []\n",
             "scenarios/marked.yaml": b"# vehicle_sil_simulation: 3\nsteps: []\n"}
    for name, data in files.items():
        (root / name).parent.mkdir(exist_ok=True)
        (root / name).write_bytes(data)
    server, log = serve(tmp_path, root, command_changes_allowed=True)

    async def main(c: Client) -> None:
        text = "vehicle_sil_simulation: 3\n"
        for name, data in files.items():
            refused(*await c.post("api/config", {"file": name, "text": text, "stamp": sha(data)}),
                    (400, "not-a-configuration"))
        message = refused(*await c.post("api/config", {"file": FILE, "text": text + "\0", "stamp": sha(b"")}),
                          (422, "config-unreadable"))
        assert "a NUL character at byte 26" in message
        refused(*await c.post("api/config", {"file": "../x.yaml", "text": text, "stamp": sha(b"")}),
                (400, "outside-root"))
        refused(*await c.post("api/config", {"file": "missing.yaml", "text": text, "stamp": sha(b"")}),
                (404, "file-not-found"))
        message = refused(*await c.post("api/config", {"file": FILE, "text": text, "stamp": sha(b"")}),
                          (409, "config-changed"))
        assert message.startswith(f"{FILE} has changed since the screen read it")
        refused(*await c.post("api/config", {"file": FILE, "text": text, "stamp": None}), (409, "config-changed"))
        message = refused(*await c.post("api/config", {"file": FILE, "text": text}), (400, "invalid-field"))
        assert message.startswith("stamp is missing")
        message = refused(*await c.post("api/config", {"file": FILE, "text": text, "stamp": None, "strict": True}),
                          (400, "invalid-field"))
        assert message == "api/config takes no 'strict': the fields it takes are file, text, stamp"
        largest = "#" * MAX_TEXT
        refused(*await c.post("api/config", {"file": FILE, "text": largest + "x", "stamp": None}),
                (413, "text-too-large"))
        assert log_of(log) == [] and leftovers(root) == []  # none reached the launcher

    server(main)


@pytest.mark.skipif(not POSIX or ROOT_USER, reason="modes that this user cannot write (POSIX, not root)")
def test_a_file_that_cannot_be_replaced(tmp_path: Path, root: Path) -> None:
    saved = (root / FILE).read_bytes()
    (root / FILE).chmod(0o444)
    server, _ = serve(tmp_path, root)

    async def main(c: Client) -> None:
        text = saved.decode() + "# edited\n"
        message = refused(*await c.post("api/config", {"file": FILE, "text": text, "stamp": sha(saved)}),
                          (409, "config-busy"))
        assert message.startswith(f"{FILE} could not be replaced (the file is read-only for this user)")
        assert (root / FILE).read_bytes() == saved and leftovers(root) == []

    try:
        server(main)
    finally:
        (root / FILE).chmod(0o644)


def test_a_file_that_changes_during_the_check_is_not_replaced(tmp_path: Path, root: Path) -> None:
    """Another program saves the file while the launcher checks the text: the stamp is compared again before the
    file is replaced, so that program's content stays."""
    saved = (root / FILE).read_bytes()
    server, _ = serve(tmp_path, root)

    async def main(c: Client) -> None:
        text = saved.decode() + "# stand-in: the file changes during the check\n"
        message = refused(*await c.post("api/config", {"file": FILE, "text": text, "stamp": sha(saved)}),
                          (409, "config-changed"))
        assert message.startswith(f"{FILE} has changed since the screen read it")
        assert (root / FILE).read_bytes() == saved + b"# changed by another program\n"
        assert leftovers(root) == []

    server(main)


def test_a_saved_file_is_described_again(tmp_path: Path, root: Path) -> None:
    """The descriptions of the saved file are made again before the next check of its text (the executables of
    what is saved now describe themselves), also when its modification time and size would say nothing."""
    saved = (root / FILE).read_bytes()
    server, log = serve(tmp_path, root, replay_mistakes=True)  # the saved file is no longer the recorded one

    async def main(c: Client) -> None:
        status, reply = await c.post("api/check", {"file": FILE, "text": saved.decode()})
        assert status == 200 and ["--write-descriptions" in e["argv"] for e in log_of(log)] == [True, False], reply
        before = (root / FILE).stat()
        text = saved.decode().replace("\n", "\r", 1)  # the same size
        status, reply = await c.post("api/config", {"file": FILE, "text": text, "stamp": sha(saved)})
        assert status == 200, reply
        os.utime(root / FILE, ns=(before.st_atime_ns, before.st_mtime_ns))  # the same modification time
        checks = len(log_of(log))
        # The text now differs from the recordings: the describe is all that this looks at
        await c.post("api/check", {"file": FILE, "text": text})
        assert "--write-descriptions" in log_of(log)[checks]["argv"]

    server(main)


def test_no_save(tmp_path: Path, root: Path) -> None:
    saved = (root / FILE).read_bytes()
    server, log = serve(tmp_path, root, save=False)

    async def main(c: Client) -> None:
        message = refused(*await c.post("api/config", {"file": FILE, "text": saved.decode(), "stamp": sha(saved)}),
                          (403, "save-disabled"))
        assert message.startswith("the GUI server was started with --no-save")
        status, reply = await c.get("api/session")
        assert status == 200
        assert reply["allowed"]["save"] == {"ok": False, "reason": "save-disabled", "message": message,
                                            "caution": None}
        assert log_of(log) == []

    server(main)


def test_allowed_save(tmp_path: Path, root: Path) -> None:
    expected = {"ok": True, "reason": None, "message": None}
    for allow in (False, True):
        server, _ = serve(tmp_path, root, command_changes_allowed=allow)

        async def main(c: Client) -> dict:
            status, reply = await c.get("api/session")
            assert status == 200
            sock = await c.ws()
            hello = (await sock.until(lambda m: m["type"] == "hello"))[-1]
            await sock.close()
            assert hello["allowed"]["save"] == reply["allowed"]["save"]
            return reply["allowed"]["save"]

        save = server(main)
        caution = save.pop("caution")
        assert save == expected
        if not allow:
            assert caution is None
        else:
            assert caution["code"] == "command-changes-allowed"
            assert "whoever has its token can run any command as this user" in caution["message"]


def test_the_two_options_together_are_a_usage_error(capsys: pytest.CaptureFixture[str]) -> None:
    from vehicle_sil_gui import cli
    rc = cli.main(["--no-save", "--allow-command-changes", "--no-browser"])
    assert rc == cli.EXIT_USAGE == 2
    assert "--no-save and --allow-command-changes cannot be used together" in capsys.readouterr().err


def test_save_config_checks_every_variant_and_forgets_all_variant_descriptions(tmp_path: Path) -> None:
    """When the initial un-varied check returns `usage` with `variants`, `_save_locked` checks every variant in order,
    refuses if any variant fails `decide`, cleans up request files, and invalidates descriptions for all variants."""
    import asyncio
    from vehicle_sil_gui.config_service import ConfigService, _canonical_inputs_path, _compute_inputs_sha256
    from vehicle_sil_gui.launcher import Launcher

    root = tmp_path / "root"
    root.mkdir()
    initial = "vehicle_sil_simulation: 3\n# initial\n"
    edited = "vehicle_sil_simulation: 3\n# edited\n"
    (root / "sim.yaml").write_text(initial, encoding="utf-8")

    launcher = Launcher(TEXT_LAUNCHER)
    launcher.usable = True

    calls: list[dict] = []
    variant_replies: dict[str | None, dict] = {}

    async def runner(argv: list[str], request: Path, descriptions: Path | None, text: bytes | None):
        req_doc = json.loads(request.read_text(encoding="utf-8"))
        variant = req_doc.get("variant")
        calls.append({
            "argv": argv,
            "request_path": request,
            "variant": variant,
            "descriptions": descriptions,
            "text": text,
        })
        reply = variant_replies[variant]
        return (0 if reply.get("result") == "passed" else 4), reply

    async def scenario() -> None:
        svc = ConfigService(root, launcher, check_runner=runner, command_changes_allowed=False)
        try:
            # Seed cached description stamps for multiple variants before saving.
            for v in (None, "first", "second"):
                svc.descriptions.path_of(("sim.yaml", v))
                svc.descriptions.made(("sim.yaml", v), "old-version", True)

            # 1) All variants pass with commands == "same": saves cleanly and forgets all variant descriptions.
            calls.clear()
            variant_replies.clear()
            variant_replies[None] = {
                "result": "usage",
                "variants": ["first", "second"],
                "commands": None,
                "participants": [],
                "findings": [{"severity": "error", "code": "usage", "message": "choose a variant"}],
            }
            variant_replies["first"] = {"result": "passed", "commands": "same", "participants": [], "findings": []}
            variant_replies["second"] = {"result": "passed", "commands": "same", "participants": [], "findings": []}

            res = await svc.save_config({"file": "sim.yaml", "text": edited, "stamp": sha(initial.encode())})
            assert res == {"file": "sim.yaml", "stamp": sha(edited.encode())}
            assert [c["variant"] for c in calls] == [None, "first", "second"]
            assert len({c["descriptions"] for c in calls}) == 3
            assert all(not c["request_path"].exists() for c in calls)
            assert (root / "sim.yaml").read_text(encoding="utf-8") == edited
            for v in (None, "first", "second"):
                assert svc.descriptions.made_from(("sim.yaml", v)) is None

            # 2) Second variant reports commands == "changed": refused with 403, file untouched.
            calls.clear()
            variant_replies["second"] = {
                "result": "passed",
                "commands": "changed",
                "participants": [],
                "findings": [{"severity": "note", "code": "commands-changed", "message": "variant 'second' differs"}],
            }
            with pytest.raises(Refused) as exc:
                await svc.save_config({"file": "sim.yaml", "text": initial, "stamp": sha(edited.encode())})
            assert (exc.value.status, exc.value.code) == (403, "commands-changed")
            assert [c["variant"] for c in calls] == [None, "first", "second"]
            assert all(not c["request_path"].exists() for c in calls)
            assert (root / "sim.yaml").read_text(encoding="utf-8") == edited

            # 3) Variant check returning `usage` does NOT recurse and refuses with 422.
            calls.clear()
            variant_replies["second"] = {
                "result": "usage",
                "variants": ["first", "second"],
                "commands": None,
                "participants": [],
                "findings": [{"severity": "error", "code": "usage", "message": "still usage"}],
            }
            with pytest.raises(Refused) as exc:
                await svc.save_config({"file": "sim.yaml", "text": initial, "stamp": sha(edited.encode())})
            assert (exc.value.status, exc.value.code) == (422, "config-unreadable")
            assert [c["variant"] for c in calls] == [None, "first", "second"]
            assert all(not c["request_path"].exists() for c in calls)
            assert (root / "sim.yaml").read_text(encoding="utf-8") == edited

            # 4) New file (stamp=None) with --allow-command-changes validates every variant and refuses 422 on usage.
            svc_allow = ConfigService(root, launcher, check_runner=runner, command_changes_allowed=True)
            try:
                calls.clear()
                variant_replies["second"] = {
                    "result": "usage",
                    "variants": ["first", "second"],
                    "commands": None,
                    "participants": [],
                    "findings": [{"severity": "error", "code": "usage", "message": "bad variant"}],
                }
                with pytest.raises(Refused) as exc:
                    await svc_allow.save_config({"file": "new.yaml", "text": edited, "stamp": None})
                assert (exc.value.status, exc.value.code) == (422, "config-unreadable")
                assert not (root / "new.yaml").exists()
                assert all("--compare-commands" not in c["argv"] for c in calls)

                calls.clear()
                variant_replies["second"] = {"result": "passed", "commands": None, "participants": [], "findings": []}
                res = await svc_allow.save_config({"file": "new.yaml", "text": edited, "stamp": None})
                assert res == {"file": "new.yaml", "stamp": sha(edited.encode())}
                assert [c["variant"] for c in calls] == [None, "first", "second"]
                assert all("--compare-commands" not in c["argv"] for c in calls)
                assert (root / "new.yaml").read_text(encoding="utf-8") == edited
            finally:
                await svc_allow.cleanup()
        finally:
            await svc.cleanup()

    asyncio.run(scenario())


def test_save_config_peer_stamp_toctou_cache_invalidation_and_root_boundary(tmp_path: Path) -> None:
    """Peer-referenced vehicle configs bind `stamp` to launcher `inputs_sha256`, refuse saves when only the
    peer YAML changes (including same-size/mtime and mid-save TOCTOU), invalidate caches on peer edits, and
    enforce the `--root` trust boundary on launcher-reported `peer_files`."""
    import asyncio
    from vehicle_sil_gui.config_service import ConfigService, _canonical_inputs_path, _compute_inputs_sha256
    from vehicle_sil_gui.launcher import Launcher

    root = tmp_path / "root"
    outside = tmp_path / "outside"
    (root / "peers" / "engine").mkdir(parents=True)
    (root / "vehicles").mkdir(parents=True)
    outside.mkdir()

    peer_v1 = "vehicle_sil_peer: 1\nname: Engine\ncommand: [./engine_v1]\n"
    peer_v2 = "vehicle_sil_peer: 1\nname: Engine\ncommand: [./engine_v2]\n"
    assert len(peer_v1.encode()) == len(peer_v2.encode())
    peer_file = root / "peers" / "engine" / "peer.yaml"
    peer_file.write_text(peer_v1, encoding="utf-8")

    outside_peer = outside / "peer.yaml"
    outside_peer.write_text(peer_v1, encoding="utf-8")

    sim_v1 = (
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n  - peer: ../peers/engine/peer.yaml\n"
    )
    sim_edited = sim_v1 + "# non-command edit\n"
    sim_file = root / "vehicles" / "sim.yaml"
    sim_file.write_text(sim_v1, encoding="utf-8")

    launcher = Launcher(TEXT_LAUNCHER)
    launcher.usable = True
    launcher._stamp = ("fake", 1)

    def inputs_digest(sim_bytes: bytes, peer_path: Path) -> str:
        p_sha = sha(peer_path.read_bytes())
        return _compute_inputs_sha256(
            sha(sim_bytes), [("../peers/engine/peer.yaml", _canonical_inputs_path(peer_path.resolve()), p_sha)],
        )

    mutate_peer_during_check = {"armed": False}
    escape_mode = {"peer_entry": None}

    async def runner(argv: list[str], request: Path, descriptions: Path | None, text: bytes | None):
        if escape_mode["peer_entry"] is not None:
            entry = escape_mode["peer_entry"]
            return 0, {
                "result": "passed",
                "commands": "same",
                "participants": [{"name": "Engine", "status": "described"}],
                "networks": [{"name": "CAN1"}],
                "findings": [],
                "file_sha256": sha(text if text is not None else sim_file.read_bytes()),
                "inputs_sha256": "f" * 64,
                "peer_files": [entry],
                "hot_eligibility": {"eligible": True, "reason": None, "message": None},
            }
        cur_peer_sha = sha(peer_file.read_bytes())
        peer_rec = {"peer": "../peers/engine/peer.yaml", "file": "vehicles/../peers/engine/peer.yaml", "sha256": cur_peer_sha}
        cur_sim_bytes = sim_file.read_bytes()
        checked_bytes = text if text is not None else cur_sim_bytes
        res: dict = {
            "result": "passed",
            "commands": "same" if "--compare-commands" in argv else None,
            "participants": [{"name": "Engine", "status": "described"}],
            "networks": [{"name": "CAN1"}],
            "findings": [],
            "file_sha256": sha(checked_bytes),
            "inputs_sha256": inputs_digest(checked_bytes, peer_file),
            "peer_files": [peer_rec],
            "hot_eligibility": {"eligible": True, "reason": None, "message": None},
        }
        if "--compare-commands" in argv:
            res["compared_peer_files"] = [peer_rec]
            res["compared_inputs_sha256"] = inputs_digest(cur_sim_bytes, peer_file)
        if mutate_peer_during_check["armed"]:
            mutate_peer_during_check["armed"] = False
            st = peer_file.stat()
            peer_file.write_text(peer_v1, encoding="utf-8")
            os.utime(peer_file, ns=(st.st_atime_ns, st.st_mtime_ns))
        return 0, res

    async def scenario() -> None:
        svc = ConfigService(root, launcher, check_runner=runner, command_changes_allowed=False)
        svc_allow = ConfigService(root, launcher, check_runner=runner, command_changes_allowed=True)
        try:
            # 1) GET api/config returns combined inputs_sha256 stamp for peer-referencing config.
            got = await svc.get_config("vehicles/sim.yaml")
            stamp_v1 = got["stamp"]
            assert stamp_v1 == inputs_digest(sim_v1.encode(), peer_file)
            assert stamp_v1 != sha(sim_v1.encode())

            # Warm caches & descriptions via check.
            await svc.check({"file": "vehicles/sim.yaml"})
            assert await svc.cached_names("vehicles/sim.yaml", None) == ["Engine"]
            assert await svc.cached_networks("vehicles/sim.yaml", None) == ["CAN1"]
            assert await svc.cached_inspection("vehicles/sim.yaml") is not None
            assert svc.descriptions.made_from(("vehicles/sim.yaml", None)) is not None

            # 2) External edit of ONLY peer.yaml with identical size and restored mtime_ns.
            st_before = peer_file.stat()
            peer_file.write_text(peer_v2, encoding="utf-8")
            os.utime(peer_file, ns=(st_before.st_atime_ns, st_before.st_mtime_ns))
            assert (peer_file.stat().st_mtime_ns, peer_file.stat().st_size) == (st_before.st_mtime_ns, st_before.st_size)

            # Caches and descriptions must immediately see peer change (miss).
            cur_ver = await svc.read_version("vehicles/sim.yaml")
            assert await svc.cached_names("vehicles/sim.yaml", None, current_version=cur_ver) is None
            assert await svc.cached_networks("vehicles/sim.yaml", None, current_version=cur_ver) is None
            assert await svc.cached_inspection("vehicles/sim.yaml", current_version=cur_ver) is None
            assert not await svc._version_matches_current(
                svc.descriptions.made_from(("vehicles/sim.yaml", None)), cur_ver,
            )

            # Saving with old stamp (or raw sim.yaml SHA) MUST be refused 409 config-changed.
            for bad_stamp in (stamp_v1, sha(sim_v1.encode())):
                with pytest.raises(Refused) as exc:
                    await svc.save_config({"file": "vehicles/sim.yaml", "text": sim_edited, "stamp": bad_stamp})
                assert (exc.value.status, exc.value.code) == (409, "config-changed")
            assert sim_file.read_text(encoding="utf-8") == sim_v1
            assert peer_file.read_text(encoding="utf-8") == peer_v2

            # 3) Reload -> legitimate save succeeds, updates ONLY sim.yaml, leaves peer.yaml untouched.
            reloaded = await svc.get_config("vehicles/sim.yaml")
            stamp_v2 = reloaded["stamp"]
            assert stamp_v2 == inputs_digest(sim_v1.encode(), peer_file) and stamp_v2 != stamp_v1
            saved = await svc.save_config({"file": "vehicles/sim.yaml", "text": sim_edited, "stamp": stamp_v2})
            assert saved == {"file": "vehicles/sim.yaml", "stamp": inputs_digest(sim_edited.encode(), peer_file)}
            assert sim_file.read_text(encoding="utf-8") == sim_edited
            assert peer_file.read_text(encoding="utf-8") == peer_v2

            # 4) TOCTOU edit of peer.yaml while save check is running -> refused 409 config-changed.
            mutate_peer_during_check["armed"] = True
            with pytest.raises(Refused) as exc:
                await svc.save_config({"file": "vehicles/sim.yaml", "text": sim_v1, "stamp": saved["stamp"]})
            assert (exc.value.status, exc.value.code) == (409, "config-changed")
            assert sim_file.read_text(encoding="utf-8") == sim_edited

            # 5) --root trust boundary: escaping peer path (relative .., absolute, leading \, symlink) refused 400 outside-root.
            escape_cases = [
                {"peer": "../../outside/peer.yaml", "file": str(outside_peer), "sha256": sha(peer_v1.encode())},
                {"peer": str(outside_peer), "file": None, "sha256": None},
                {"peer": r"\\server\share\peer.yaml", "file": None, "sha256": None},
                {"peer": r"\outside\peer.yaml", "file": None, "sha256": None},
                {"peer": "../peers/engine/peer.yaml", "file": r"\\server\share\peer.yaml", "sha256": sha(peer_v1.encode())},
            ]
            if POSIX:
                sym = root / "peers" / "escape.yaml"
                sym.symlink_to(outside_peer)
                escape_cases.append({"peer": "../peers/escape.yaml", "file": "peers/escape.yaml", "sha256": sha(peer_v1.encode())})
            fresh_stamp = (await svc_allow.get_config("vehicles/sim.yaml"))["stamp"]
            for entry in escape_cases:
                escape_mode["peer_entry"] = entry
                with pytest.raises(Refused) as exc:
                    await svc_allow.save_config({"file": "vehicles/sim.yaml", "text": sim_v1, "stamp": fresh_stamp})
                assert (exc.value.status, exc.value.code) == (400, "outside-root"), entry
                with pytest.raises(Refused) as exc:
                    await svc_allow.check({"file": "vehicles/sim.yaml", "text": sim_v1})
                assert (exc.value.status, exc.value.code) == (400, "outside-root"), entry
                with pytest.raises(Refused) as exc:
                    await svc_allow.get_config("vehicles/sim.yaml")
                assert (exc.value.status, exc.value.code) == (400, "outside-root"), entry
            escape_mode["peer_entry"] = None
            assert sim_file.read_text(encoding="utf-8") == sim_edited
        finally:
            await svc.cleanup()
            await svc_allow.cleanup()

    asyncio.run(scenario())


def test_peer_reference_cache_propagation_describe_recovery_toctou_and_symlink_unit(tmp_path: Path) -> None:
    """Unit regressions for B1 (same-content TOCTOU symlink swap + circular symlink inside root),
    B2 (resolve_run cache hit + record_staged_check keeping peer_files), B3 (describe Refused recovery),
    B4-rev (symlinked vehicle YAML save), and #7 minor (external peer edit + unreadable text -> 409)."""
    import asyncio
    from vehicle_sil_gui.config_service import ConfigService, _canonical_inputs_path, _compute_inputs_sha256
    from vehicle_sil_gui.contracts import RunRequest
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.runtime_protocol import ConfigInspection, HotDecision

    root = tmp_path / "root"
    outside = tmp_path / "outside"
    (root / "peers" / "engine").mkdir(parents=True)
    (root / "sub").mkdir(parents=True)
    outside.mkdir()

    peer_v1 = "vehicle_sil_peer: 1\nname: EngineA\ncommand: [./engine]\n"
    peer_v2 = "vehicle_sil_peer: 1\nname: EngineB\ncommand: [./engine]\n"
    assert len(peer_v1.encode()) == len(peer_v2.encode())
    peer_file = root / "peers" / "engine" / "peer.yaml"
    peer_file.write_text(peer_v1, encoding="utf-8")
    outside_same = outside / "same.yaml"
    outside_same.write_text(peer_v1, encoding="utf-8")

    sim_text = (
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n  - peer: peers/engine/peer.yaml\n"
    )
    sim_file = root / "sim.yaml"
    sim_file.write_text(sim_text, encoding="utf-8")

    launcher = Launcher(TEXT_LAUNCHER)
    launcher.usable = True
    launcher._stamp = ("fake", 1)

    state = {"fail_describe": False, "unreadable_text": False, "circular_peer": False}
    describe_calls = {"n": 0}
    seen_compare_args: list[str] = []

    def cur_name() -> str:
        return "EngineB" if "EngineB" in peer_file.read_text(encoding="utf-8") else "EngineA"

    async def runner(argv: list[str], request: Path, descriptions: Path | None, text: bytes | None):
        if "--compare-commands" in argv:
            seen_compare_args.append(argv[argv.index("--compare-commands") + 1])
        if "--write-descriptions" in argv:
            describe_calls["n"] += 1
            if state["fail_describe"]:
                raise Refused(504, "check-timeout", "simulated peer describe hang")
        if state["circular_peer"]:
            checked_bytes = text if text is not None else sim_file.read_bytes()
            cur_sim_bytes = sim_file.read_bytes()
            loop_inputs = _compute_inputs_sha256(sha(checked_bytes), [("peers/loop.yaml", "", "unreadable")])
            loop_compared = _compute_inputs_sha256(sha(cur_sim_bytes), [("peers/loop.yaml", "", "unreadable")])
            return 1, {
                "result": "failed",
                "commands": "same" if "--compare-commands" in argv else None,
                "participants": [],
                "networks": [{"name": "CAN1"}],
                "findings": [{"severity": "error", "code": "peer-file", "message": "circular symlink"}],
                "file_sha256": sha(checked_bytes),
                "inputs_sha256": loop_inputs,
                "peer_files": [{"peer": "peers/loop.yaml", "file": None, "sha256": None}],
                "compared_peer_files": [{"peer": "peers/loop.yaml", "file": None, "sha256": None}],
                "compared_inputs_sha256": loop_compared,
                "hot_eligibility": {"eligible": True, "reason": None, "message": None},
            }
        cur_peer_sha = sha(peer_file.read_bytes())
        peer_rec = {"peer": "peers/engine/peer.yaml", "file": "peers/engine/peer.yaml", "sha256": cur_peer_sha}
        cur_sim_bytes = sim_file.read_bytes()
        checked_bytes = text if text is not None else cur_sim_bytes
        peer_tuple = [("peers/engine/peer.yaml", _canonical_inputs_path(peer_file.resolve()), cur_peer_sha)]
        inputs_sha = _compute_inputs_sha256(sha(checked_bytes), peer_tuple)
        compared_sha = _compute_inputs_sha256(sha(cur_sim_bytes), peer_tuple)
        if state["unreadable_text"] and "--text-from-stdin" in argv:
            return 3, {
                "result": "unreadable",
                "commands": "not_compared",
                "participants": [],
                "networks": [],
                "findings": [{"severity": "error", "code": "yaml-syntax", "message": "bad yaml"}],
                "file_sha256": sha(checked_bytes),
                "compared_peer_files": [peer_rec],
                "compared_inputs_sha256": compared_sha,
                "hot_eligibility": {"eligible": False, "reason": "config-unreadable", "message": "bad yaml"},
            }
        status = "described" if (descriptions is None or "--write-descriptions" in argv or descriptions.exists()) else "not_described"
        if "--write-descriptions" in argv and descriptions is not None:
            descriptions.write_text("{}", encoding="utf-8")
        res: dict = {
            "result": "passed",
            "commands": "same" if "--compare-commands" in argv else None,
            "participants": [{"name": cur_name(), "status": status}],
            "networks": [{"name": "CAN1"}],
            "findings": [],
            "file_sha256": sha(checked_bytes),
            "inputs_sha256": inputs_sha,
            "peer_files": [peer_rec],
            "hot_eligibility": {"eligible": True, "reason": None, "message": None},
        }
        if "--compare-commands" in argv:
            res["compared_peer_files"] = [peer_rec]
            res["compared_inputs_sha256"] = compared_sha
        return 0, res

    async def inspect_fn(relative: str, **kwargs) -> ConfigInspection:
        cur_peer_sha = sha(peer_file.read_bytes())
        file_sha = sha((root / relative).read_bytes())
        inputs_sha = _compute_inputs_sha256(
            file_sha, [("peers/engine/peer.yaml", _canonical_inputs_path(peer_file.resolve()), cur_peer_sha)],
        )
        return ConfigInspection(
            hot=HotDecision(True),
            participants=[cur_name()],
            networks=["CAN1"],
            file_sha256=file_sha,
            result="passed",
            peer_files=({"peer": "peers/engine/peer.yaml", "file": "peers/engine/peer.yaml", "sha256": cur_peer_sha},),
            inputs_sha256=inputs_sha,
        )

    async def scenario() -> None:
        svc = ConfigService(root, launcher, check_runner=runner, command_changes_allowed=True)
        try:
            # --- B2: resolve_run cache hit preserves enriched peer_files; record_staged_check never drops them ---
            req = RunRequest(file="sim.yaml")
            cfg = svc.resolve("sim.yaml")
            r1 = await svc.resolve_run(cfg, req, None, need_metadata=True, force_live_inspect=False, inspect_fn=inspect_fn)
            assert r1.checked_version is not None and len(r1.checked_version.peer_files) == 1
            # 2nd resolve_run hits cache AND still propagates peer_files!
            r2 = await svc.resolve_run(cfg, req, None, need_metadata=True, force_live_inspect=False, inspect_fn=inspect_fn)
            assert r2.checked_version is not None and len(r2.checked_version.peer_files) == 1
            _, staged_chk = await runner([], Path("sim.yaml"), None, None)
            await svc.record_staged_check("sim.yaml", None, r2.checked_version, staged_chk)
            assert await svc.cached_names("sim.yaml", None) == ["EngineA"]
            assert await svc.cached_networks("sim.yaml", None) == ["CAN1"]
            # Edit ONLY peer.yaml with identical size + restored mtime_ns -> caches MUST invalidate immediately!
            st_p = peer_file.stat()
            peer_file.write_text(peer_v2, encoding="utf-8")
            os.utime(peer_file, ns=(st_p.st_atime_ns, st_p.st_mtime_ns))
            assert await svc.cached_names("sim.yaml", None) is None
            assert await svc.cached_networks("sim.yaml", None) is None
            assert await svc.cached_inspection("sim.yaml") is None
            # Restore peer_v1.
            peer_file.write_text(peer_v1, encoding="utf-8")

            # --- B3: failed _describe_locked on peer config must NOT poison Descriptions ---
            state["fail_describe"] = True
            res_fail = await svc.check({"file": "sim.yaml", "text": sim_text})
            assert res_fail["check"]["participants"][0]["status"] == "not_described"
            assert svc.descriptions.made_from(("sim.yaml", None)) is None
            assert describe_calls["n"] == 1
            # Fix peer (without touching sim.yaml) -> next text check re-describes and succeeds!
            state["fail_describe"] = False
            res_ok = await svc.check({"file": "sim.yaml", "text": sim_text})
            assert res_ok["check"]["participants"][0]["status"] == "described"
            assert describe_calls["n"] == 2

            # --- #7 §5 minor: external peer edit + syntax-error text -> 409 config-changed (not 422) ---
            stamp_before_peer_edit = (await svc.get_config("sim.yaml"))["stamp"]
            peer_file.write_text(peer_v2, encoding="utf-8")
            state["unreadable_text"] = True
            with pytest.raises(Refused) as exc:
                await svc.save_config({
                    "file": "sim.yaml",
                    "text": sim_text + "  broken: [unterminated\n",
                    "stamp": stamp_before_peer_edit,
                })
            assert (exc.value.status, exc.value.code) == (409, "config-changed")
            state["unreadable_text"] = False
            peer_file.write_text(peer_v1, encoding="utf-8")

            # --- B1 TOCTOU: swapping peer to outside-root symlink with IDENTICAL bytes -> rejected ---
            if POSIX:
                verified = svc._ensure_peer_files_in_root(
                    "sim.yaml",
                    {"peer_files": [{"peer": "peers/engine/peer.yaml", "file": "peers/engine/peer.yaml", "sha256": sha(peer_v1.encode())}]},
                )
                assert len(verified) == 1
                peer_file.unlink()
                peer_file.symlink_to(outside_same)
                assert not svc._verify_peer_entries_unchanged_sync("sim.yaml", verified)
                peer_file.unlink()
                peer_file.write_text(peer_v1, encoding="utf-8")

                # --- #8 Note 1: inside-root circular symlink does NOT trigger false 409 config-changed ---
                loop_link = root / "peers" / "loop.yaml"
                loop_link.symlink_to("loop.yaml")
                state["circular_peer"] = True
                loop_stamp = _compute_inputs_sha256(sha(sim_file.read_bytes()), [("peers/loop.yaml", "", "unreadable")])
                saved_loop = await svc.save_config({"file": "sim.yaml", "text": sim_text, "stamp": loop_stamp})
                assert saved_loop["file"] == "sim.yaml"
                state["circular_peer"] = False

                # --- B4-rev: symlinked vehicle YAML passes config.relative to --compare-commands ---
                real_sub = root / "sub" / "real.yaml"
                real_sub.write_text(sim_text, encoding="utf-8")
                link_veh = root / "link.yaml"
                link_veh.symlink_to(real_sub)
                seen_compare_args.clear()
                link_stamp = (await svc.get_config("link.yaml"))["stamp"]
                saved_link = await svc.save_config({"file": "link.yaml", "text": sim_text, "stamp": link_stamp})
                assert saved_link["file"] == "link.yaml"
                assert seen_compare_args == ["link.yaml"]
        finally:
            await svc.cleanup()

    asyncio.run(scenario())


def test_peer_byte_hint_skips_windows_paths_and_catches_yaml_escapes() -> None:
    """Direct-only configs with Windows backslashes skip file-only preflight; YAML escapes of `peer` still trigger it."""
    from vehicle_sil_gui.config_service import _may_reference_peers

    for direct in (
        b"vehicle_sil_simulation: 3\nparticipants:\n  - name: E\n    command: ['C:\\Users\\dev\\ecu.exe']\n",
        b'vehicle_sil_simulation: 3\nparticipants:\n  - name: E\n    command: ["C:\\\\tools\\\\bin\\\\ecu.exe"]\n',
        b"vehicle_sil_simulation: 3\n# \\\\server\\share\\x64\\ecu.exe\n",
    ):
        assert not _may_reference_peers(direct), direct

    for escaped in (
        b'participants:\n  - peer: a/peer.yaml\n',
        b'participants:\n  - "\\x70eer": a/peer.yaml\n',
        b'participants:\n  - "pe\\x65r": a/peer.yaml\n',
        b'participants:\n  - "\\u0070eer": a/peer.yaml\n',
        b'participants:\n  - "\\U00000070eer": a/peer.yaml\n',
        b'participants:\n  - "pe\\\ner": a/peer.yaml\n',
    ):
        assert _may_reference_peers(escaped), escaped

    from vehicle_sil_gui.config_service import _canonical_inputs_path

    assert _canonical_inputs_path("/tmp/a/peer.yaml") == "/tmp/a/peer.yaml"
    assert _canonical_inputs_path(r"c:\Work\peers\peer.yaml") == "C:/Work/peers/peer.yaml"
    assert _canonical_inputs_path("C:/Work/peers/peer.yaml") == "C:/Work/peers/peer.yaml"
    assert _canonical_inputs_path(r"\\?\c:\Work\peers\peer.yaml") == "C:/Work/peers/peer.yaml"
    assert _canonical_inputs_path(r"\\?\UNC\srv\share\peer.yaml") == "//srv/share/peer.yaml"


@pytest.mark.skipif(not POSIX, reason="requires POSIX symlinks")
def test_save_and_cache_detect_symlink_retarget_within_identical_peer_set(tmp_path: Path) -> None:
    """When Left->A/peer.yaml, Right->B/peer.yaml, Rear->rear.yaml (symlink->A/peer.yaml) all have identical bytes,
    retargeting rear.yaml to B/peer.yaml invalidates caches and refuses stale-stamp saves with 409 config-changed."""
    import asyncio
    from vehicle_sil_gui.config_service import ConfigService, _canonical_inputs_path, _compute_inputs_sha256
    from vehicle_sil_gui.launcher import Launcher

    root = tmp_path / "root"
    (root / "A").mkdir(parents=True)
    (root / "B").mkdir(parents=True)
    peer_body = "vehicle_sil_peer: 1\nname: Engine\ncommand: [./ecu]\n"
    peer_a = root / "A" / "peer.yaml"
    peer_b = root / "B" / "peer.yaml"
    peer_a.write_text(peer_body, encoding="utf-8")
    peer_b.write_text(peer_body, encoding="utf-8")
    rear_link = root / "rear.yaml"
    rear_link.symlink_to(peer_a)

    sim_text = (
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n"
        "  - name: Left\n    peer: A/peer.yaml\n"
        "  - name: Left2\n    peer: A/peer.yaml\n"
        "  - name: Right\n    peer: B/peer.yaml\n"
        "  - name: Rear\n    peer: rear.yaml\n"
    )
    sim_file = root / "sim.yaml"
    sim_file.write_text(sim_text, encoding="utf-8")

    launcher = Launcher(TEXT_LAUNCHER)
    launcher.usable = True
    launcher._stamp = ("fake", 1)

    def build_peer_records() -> tuple[list[dict], str]:
        recs = []
        payload = bytearray(b"vehicle_sil_inputs_v1\0" + sha(sim_file.read_bytes()).encode() + b"\0")
        for p in ("A/peer.yaml", "B/peer.yaml", "rear.yaml"):
            resolved = (root / p).resolve()
            digest = sha(resolved.read_bytes())
            recs.append({"peer": p, "file": p, "sha256": digest})
            payload += p.encode() + b"\0" + str(resolved).encode() + b"\0" + digest.encode() + b"\0"
        return recs, sha(bytes(payload))

    async def runner(argv: list[str], request: Path, descriptions: Path | None, text: bytes | None):
        recs, compared_sha = build_peer_records()
        checked_bytes = text if text is not None else sim_file.read_bytes()
        payload = bytearray(b"vehicle_sil_inputs_v1\0" + sha(checked_bytes).encode() + b"\0")
        for r in recs:
            resolved = (root / r["file"]).resolve()
            payload += r["peer"].encode() + b"\0" + str(resolved).encode() + b"\0" + r["sha256"].encode() + b"\0"
        res: dict = {
            "result": "passed",
            "commands": "same" if "--compare-commands" in argv else None,
            "participants": [{"name": n, "status": "described"} for n in ("Left", "Left2", "Right", "Rear")],
            "networks": [{"name": "CAN1"}],
            "findings": [],
            "file_sha256": sha(checked_bytes),
            "inputs_sha256": sha(bytes(payload)),
            "peer_files": recs,
            "hot_eligibility": {"eligible": True, "reason": None, "message": None},
        }
        if "--compare-commands" in argv:
            res["compared_peer_files"] = recs
            res["compared_inputs_sha256"] = compared_sha
        return 0, res

    async def scenario() -> None:
        svc = ConfigService(root, launcher, check_runner=runner, command_changes_allowed=False)
        try:
            got_a = await svc.get_config("sim.yaml")
            await svc.check({"file": "sim.yaml"})
            assert await svc.cached_names("sim.yaml", None) == ["Left", "Left2", "Right", "Rear"]
            assert await svc.cached_inspection("sim.yaml") is not None

            # Retarget ONLY rear.yaml from A/peer.yaml to B/peer.yaml (identical bytes, sim.yaml untouched).
            rear_link.unlink()
            rear_link.symlink_to(peer_b)

            # Caches and descriptions immediately miss.
            cur_ver = await svc.read_version("sim.yaml")
            assert await svc.cached_names("sim.yaml", None, current_version=cur_ver) is None
            assert await svc.cached_networks("sim.yaml", None, current_version=cur_ver) is None
            assert await svc.cached_inspection("sim.yaml", current_version=cur_ver) is None
            assert not await svc._version_matches_current(svc.descriptions.made_from(("sim.yaml", None)), cur_ver)

            # Stale stamp save MUST be refused 409 config-changed.
            edited = sim_text + "# edit\n"
            with pytest.raises(Refused) as exc:
                await svc.save_config({"file": "sim.yaml", "text": edited, "stamp": got_a["stamp"]})
            assert (exc.value.status, exc.value.code) == (409, "config-changed")
            assert sim_file.read_text(encoding="utf-8") == sim_text

            # Reload -> legitimate save succeeds.
            got_b = await svc.get_config("sim.yaml")
            assert got_b["stamp"] != got_a["stamp"]
            saved = await svc.save_config({"file": "sim.yaml", "text": edited, "stamp": got_b["stamp"]})
            assert saved["file"] == "sim.yaml"
            assert sim_file.read_text(encoding="utf-8") == edited
        finally:
            await svc.cleanup()

    asyncio.run(scenario())


@pytest.mark.skipif(not POSIX, reason="requires POSIX symlinks")
def test_resolve_run_trace_env_preserves_peer_files_and_blocks_staged_check_poisoning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Under VEHICLE_SIL_TRACE=1 with need_metadata=False, resolve_run keeps preflight peer_files on
    checked_version and record_staged_check refuses to cache when rear.yaml flips A->B (identical bytes)."""
    import asyncio
    from vehicle_sil_gui.config_service import ConfigService, _canonical_inputs_path, _compute_inputs_sha256
    from vehicle_sil_gui.contracts import RunRequest
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.runtime_protocol import ConfigInspection, HotDecision

    root = tmp_path / "root"
    (root / "A").mkdir(parents=True)
    (root / "B").mkdir(parents=True)
    peer_body = "vehicle_sil_peer: 1\nname: Engine\ncommand: [./ecu]\n"
    peer_a = root / "A" / "peer.yaml"
    peer_b = root / "B" / "peer.yaml"
    peer_a.write_text(peer_body, encoding="utf-8")
    peer_b.write_text(peer_body, encoding="utf-8")
    rear_link = root / "rear.yaml"
    rear_link.symlink_to(peer_a)
    sim_text = (
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n  - name: Rear\n    peer: rear.yaml\n"
    )
    sim_file = root / "sim.yaml"
    sim_file.write_text(sim_text, encoding="utf-8")

    launcher = Launcher(TEXT_LAUNCHER)
    launcher.usable = True
    launcher._stamp = ("fake", 1)

    def cur_check_doc() -> dict:
        sim_sha = sha(sim_file.read_bytes())
        resolved = rear_link.resolve()
        peer_sha = sha(resolved.read_bytes())
        inputs_sha = _compute_inputs_sha256(
            sim_sha, [("rear.yaml", _canonical_inputs_path(resolved), peer_sha)],
        )
        return {
            "result": "passed",
            "participants": [{"name": "Rear_From_A", "status": "described"}],
            "networks": [{"name": "CAN1"}],
            "findings": [],
            "file_sha256": sim_sha,
            "inputs_sha256": inputs_sha,
            "peer_files": [{"peer": "rear.yaml", "file": "rear.yaml", "sha256": peer_sha}],
            "hot_eligibility": {"eligible": False, "reason": "trace-enabled", "message": "trace"},
        }

    async def runner(argv: list[str], request: Path, descriptions: Path | None, text: bytes | None):
        return 0, cur_check_doc()

    async def guard_inspect_fn(relative: str, **kwargs) -> ConfigInspection:
        # Mirrors ServeRuntime._inspect_unlocked when VEHICLE_SIL_TRACE=1 and need_metadata=False.
        return ConfigInspection(hot=HotDecision(False, "trace-enabled", "trace"))

    async def scenario() -> None:
        monkeypatch.setenv("VEHICLE_SIL_TRACE", "1")
        svc = ConfigService(root, launcher, check_runner=runner)
        try:
            cfg = svc.resolve("sim.yaml")
            resolved_run = await svc.resolve_run(
                cfg, RunRequest(file="sim.yaml"), None,
                need_metadata=False, force_live_inspect=False, inspect_fn=guard_inspect_fn,
            )
            assert resolved_run.checked_version is not None
            assert len(resolved_run.checked_version.peer_files) == 1
            assert resolved_run.checked_version.peer_files[0].resolved_path == peer_a.resolve()

            # Capture staged check emitted for A, then flip rear.yaml -> B (identical bytes!).
            staged_doc_a = cur_check_doc()
            rear_link.unlink()
            rear_link.symlink_to(peer_b)

            await svc.record_staged_check("sim.yaml", None, resolved_run.checked_version, staged_doc_a)
            assert await svc.cached_names("sim.yaml", None) is None
            assert await svc.cached_networks("sim.yaml", None) is None
        finally:
            await svc.cleanup()

    asyncio.run(scenario())


def test_resolve_run_resident_prepare_does_not_mix_preflight_peers_into_cache(tmp_path: Path) -> None:
    """Resident `prepare` events carry no peer_files/inputs_sha256: if peer.yaml flips Motor1->Motor2 during
    prepare and back to Motor1 before returning, resolve_run must NOT stitch preflight's peer provenance onto
    prepare's participants or cache Motor2, while keeping checked_version peer validation and staged check caching."""
    import asyncio
    from vehicle_sil_gui.config_service import ConfigService, _canonical_inputs_path, _compute_inputs_sha256
    from vehicle_sil_gui.contracts import RunRequest
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.runtime_protocol import ConfigInspection, HotDecision

    root = tmp_path / "root"
    root.mkdir()
    peer_file = root / "peer.yaml"

    def peer_yaml(name: str) -> str:
        return f"vehicle_sil_peer: 1\nname: {name}\ncommand: [./ecu]\n"

    peer_file.write_text(peer_yaml("Motor1"), encoding="utf-8")
    sim_file = root / "sim.yaml"
    sim_file.write_text(
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n  - peer: peer.yaml\n",
        encoding="utf-8",
    )

    launcher = Launcher(TEXT_LAUNCHER)
    launcher.usable = True
    launcher._stamp = ("fake", 1)

    def cur_check_doc() -> dict:
        sim_sha = sha(sim_file.read_bytes())
        peer_bytes = peer_file.read_bytes()
        peer_sha = sha(peer_bytes)
        name = "Motor2" if b"Motor2" in peer_bytes else "Motor1"
        inputs_sha = _compute_inputs_sha256(
            sim_sha, [("peer.yaml", _canonical_inputs_path(peer_file.resolve()), peer_sha)],
        )
        return {
            "result": "passed",
            "participants": [{"name": name, "status": "described"}],
            "networks": [{"name": "CAN1"}],
            "findings": [],
            "file_sha256": sim_sha,
            "inputs_sha256": inputs_sha,
            "peer_files": [{"peer": "peer.yaml", "file": "peer.yaml", "sha256": peer_sha}],
            "hot_eligibility": {"eligible": True, "reason": None, "message": None},
        }

    async def runner(argv: list[str], request: Path, descriptions: Path | None, text: bytes | None):
        return 0, cur_check_doc()

    async def scenario() -> None:
        svc = ConfigService(root, launcher, check_runner=runner)
        try:
            cfg = svc.resolve("sim.yaml")

            # 1-3) Preflight sees Motor1; resident `prepare` reads Motor2 (no peer_files), then disk reverts to Motor1.
            async def flip_prepare_inspect(relative: str, **kwargs) -> ConfigInspection:
                peer_file.write_text(peer_yaml("Motor2"), encoding="utf-8")
                try:
                    insp = ConfigInspection(
                        hot=HotDecision(True),
                        participants=["Motor2"],
                        networks=["CAN1"],
                        file_sha256=sha(sim_file.read_bytes()),
                        result="passed",
                    )
                finally:
                    peer_file.write_text(peer_yaml("Motor1"), encoding="utf-8")
                return insp

            req = RunRequest(file="sim.yaml", connect={"CAN1": "vcan_unlisted"})
            resolved = await svc.resolve_run(
                cfg, req, None, need_metadata=True, force_live_inspect=True, inspect_fn=flip_prepare_inspect,
            )

            # 4) Run start aborted by unlisted connect target; checked_version still tracks Motor1 peer provenance.
            assert resolved.checked_version is not None and len(resolved.checked_version.peer_files) == 1
            with pytest.raises(Refused) as exc:
                svc.validate_connect_targets(
                    "sim.yaml",
                    resolved.intent.get("connect", {}),
                    resolved.known_networks,
                    resolved.checked_stamp,
                    resolved.checked_sha256,
                    checked_version=resolved.checked_version,
                )
            assert (exc.value.status, exc.value.code) == (400, "target-not-listed")

            # Verified caches MUST NOT be poisoned with Motor2.
            assert await svc.cached_names("sim.yaml", None) is None
            assert await svc.cached_networks("sim.yaml", None) is None
            assert await svc.cached_inspection("sim.yaml") is None

            # 5) Re-check with --disable Motor1 succeeds cleanly (NOT 400 unknown-participant).
            chk = await svc.check({"file": "sim.yaml", "disable": ["Motor1"]})
            assert chk["check"]["result"] == "passed"
            assert chk["disable"] == ["Motor1"]
            assert await svc.cached_names("sim.yaml", None) == ["Motor1"]

            # Adjacent check: unchanged control with resident `prepare` + staged check (same-read peer_files vs omitted).
            svc._names.clear()
            svc._networks.clear()
            svc._inspections.clear()

            async def steady_prepare_inspect(relative: str, **kwargs) -> ConfigInspection:
                return ConfigInspection(
                    hot=HotDecision(True),
                    participants=["Motor1"],
                    networks=["CAN1"],
                    file_sha256=sha(sim_file.read_bytes()),
                    result="passed",
                )

            steady = await svc.resolve_run(
                cfg, RunRequest(file="sim.yaml"), None,
                need_metadata=False, force_live_inspect=True, inspect_fn=steady_prepare_inspect,
            )
            assert steady.checked_version is not None and len(steady.checked_version.peer_files) == 1
            assert await svc.cached_names("sim.yaml", None) is None

            # Staged check omitting peer_files on a peer config refuses to mix checked_version.peer_files into cache.
            staged_no_peers = cur_check_doc()
            staged_no_peers.pop("peer_files")
            staged_no_peers.pop("inputs_sha256")
            await svc.record_staged_check("sim.yaml", None, steady.checked_version, staged_no_peers)
            assert await svc.cached_names("sim.yaml", None) is None

            # Real staged check WITH same-read peer_files caches Motor1 cleanly.
            await svc.record_staged_check("sim.yaml", None, steady.checked_version, cur_check_doc())
            assert await svc.cached_names("sim.yaml", None) == ["Motor1"]
            assert await svc.cached_networks("sim.yaml", None) == ["CAN1"]
        finally:
            await svc.cleanup()

    asyncio.run(scenario())


@pytest.mark.skipif(not POSIX, reason="POSIX symlinks required")
def test_peer_circular_symlink_in_root_vs_outside_and_bounce_unit(tmp_path: Path) -> None:
    """Distinguishes in-root circular peer symlinks (unreadable, sha=None) from outside-root
    and bounce-outside circular symlinks (400 outside-root) identically on Python 3.12/3.13/3.14."""
    import asyncio
    from vehicle_sil_gui.config_service import ConfigService, _compute_inputs_sha256
    from vehicle_sil_gui.launcher import Launcher

    root = tmp_path / "root"
    outside = tmp_path / "outside"
    (root / "peers").mkdir(parents=True)
    outside.mkdir()

    resolved_peers = (root / "peers").resolve()
    resolved_outside = outside.resolve()

    # 1. Inside-root circular symlinks (self, mutual relative, mutual absolute, directory loop, self-growing loops)
    (root / "peers" / "self.yaml").symlink_to("self.yaml")
    (root / "peers" / "mut_a.yaml").symlink_to("mut_b.yaml")
    (root / "peers" / "mut_b.yaml").symlink_to("mut_a.yaml")
    (root / "peers" / "abs_a.yaml").symlink_to(resolved_peers / "abs_b.yaml")
    (root / "peers" / "abs_b.yaml").symlink_to(resolved_peers / "abs_a.yaml")
    (root / "peers" / "dir_loop").symlink_to("dir_loop")
    (root / "peers" / "grow").symlink_to("grow/x")
    (root / "peers" / "grow_dd").symlink_to("grow_dd/..")
    (root / "peers" / "reg.yaml").write_text("vehicle_sil_peer: 1\n", encoding="utf-8")

    # 2. Outside-root circular symlinks (relative and absolute targets) + completed-expansion escape reuse
    (outside / "out_self.yaml").symlink_to("out_self.yaml")
    (root / "peers" / "to_out_rel.yaml").symlink_to("../../outside/out_self.yaml")
    (root / "peers" / "to_out_abs.yaml").symlink_to(resolved_outside / "out_self.yaml")
    (root / "peers" / "real_dir").mkdir()
    (root / "peers" / "dir_alias").symlink_to("real_dir")
    (root / "peers" / "real_dir" / "reenter_out.yaml").symlink_to("../dir_alias/../../../outside/out_self.yaml")

    # 3. Bounce circular symlinks: root -> outside -> root (relative, absolute, directory bounce, and missing/reg prefix)
    (root / "peers" / "bounce_rel.yaml").symlink_to("../../outside/bounce_rel_out.yaml")
    (outside / "bounce_rel_out.yaml").symlink_to("../root/peers/bounce_rel.yaml")
    (root / "peers" / "bounce_abs.yaml").symlink_to(resolved_outside / "bounce_abs_out.yaml")
    (outside / "bounce_abs_out.yaml").symlink_to(resolved_peers / "bounce_abs.yaml")
    (root / "peers" / "bounce_dir").symlink_to("../../outside/bounce_dir_out")
    (outside / "bounce_dir_out").symlink_to("../root/peers/bounce_dir")
    (root / "peers" / "sym_missing_bounce.yaml").symlink_to("no_such_dir/../bounce_rel.yaml")
    # Outside-leg missing/regfile/chmod-000/dir bounce circular symlinks (ATK_1C/1D/1E/1F)
    (outside / "reg_out.txt").write_text("x\n", encoding="utf-8")
    (root / "peers" / "bounce_out_missing.yaml").symlink_to("../../outside/missing_sub/../bounce_out_missing_b.yaml")
    (outside / "bounce_out_missing_b.yaml").symlink_to("../root/peers/bounce_out_missing.yaml")
    (root / "peers" / "bounce_out_reg.yaml").symlink_to("../../outside/reg_out.txt/../bounce_out_reg_b.yaml")
    (outside / "bounce_out_reg_b.yaml").symlink_to("../root/peers/bounce_out_reg.yaml")
    (root / "peers" / "bounce_out_noacc.yaml").symlink_to("../../outside/noacc/../bounce_out_noacc_b.yaml")
    (outside / "bounce_out_noacc_b.yaml").symlink_to("../root/peers/bounce_out_noacc.yaml")
    (root / "peers" / "bounce_dir_out_missing").symlink_to("../../outside/missing_sub/../bounce_dir_out_missing_b")
    (outside / "bounce_dir_out_missing_b").symlink_to("../root/peers/bounce_dir_out_missing")

    # 4. In-root vs outside-root unreadable chmod 000 directories (PermissionError fallback)
    noacc_in = root / "peers" / "noacc"
    noacc_in.mkdir()
    (noacc_in / "p.yaml").write_text("vehicle_sil_peer: 1\n", encoding="utf-8")
    noacc_out = outside / "noacc"
    noacc_out.mkdir()
    (noacc_out / "p.yaml").write_text("vehicle_sil_peer: 1\n", encoding="utf-8")
    (root / "peers" / "noacc_link").symlink_to("../../outside/noacc")

    sim_text = (
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n  - peer: peers/self.yaml\n"
    )
    sim_file = root / "sim.yaml"
    sim_file.write_text(sim_text, encoding="utf-8")

    launcher = Launcher(TEXT_LAUNCHER)
    launcher.usable = True
    launcher._stamp = ("fake", 1)

    active_peer = {"name": "peers/self.yaml"}

    async def runner(argv: list[str], request: Path, descriptions: Path | None, text: bytes | None):
        peer_name = active_peer["name"]
        checked_bytes = text if text is not None else sim_file.read_bytes()
        cur_bytes = sim_file.read_bytes()
        inputs_sha = _compute_inputs_sha256(sha(checked_bytes), [(peer_name, "", "unreadable")])
        compared_sha = _compute_inputs_sha256(sha(cur_bytes), [(peer_name, "", "unreadable")])
        rec = {"peer": peer_name, "file": None, "sha256": None}
        return 1, {
            "result": "failed",
            "commands": "same" if "--compare-commands" in argv else None,
            "participants": [],
            "networks": [{"name": "CAN1"}],
            "findings": [{"severity": "error", "code": "peer-file", "message": "circular symlink"}],
            "file_sha256": sha(checked_bytes),
            "inputs_sha256": inputs_sha,
            "peer_files": [rec],
            "compared_peer_files": [rec],
            "compared_inputs_sha256": compared_sha,
            "hot_eligibility": {"eligible": True, "reason": None, "message": None},
        }

    async def scenario() -> None:
        svc = ConfigService(root, launcher, check_runner=runner, command_changes_allowed=True)
        noacc_in.chmod(0)
        noacc_out.chmod(0)
        try:
            in_root_cases = [
                "peers/self.yaml",
                "peers/mut_a.yaml",
                "peers/abs_a.yaml",
                "peers/dir_loop/child.yaml",
                "peers/grow",
                "peers/grow/child.yaml",
                "peers/grow_dd",
                "peers/missing_dir/../self.yaml",
                "peers/noacc/p.yaml",
            ]
            for peer_rel in in_root_cases:
                entry = {"peer": peer_rel, "file": None, "sha256": None}
                resolved, outside_flag = svc._resolve_peer_candidate("sim.yaml", entry)
                assert not outside_flag, f"expected in-root for {peer_rel}, got outside"
                assert resolved.is_relative_to(svc.root.root)
                verified = svc._ensure_peer_files_in_root("sim.yaml", {"peer_files": [entry]})
                assert len(verified) == 1
                assert svc._verify_peer_entries_unchanged_sync("sim.yaml", verified)

                active_peer["name"] = peer_rel
                stamp = _compute_inputs_sha256(sha(sim_file.read_bytes()), [(peer_rel, "", "unreadable")])
                saved = await svc.save_config({"file": "sim.yaml", "text": sim_text, "stamp": stamp})
                assert saved["file"] == "sim.yaml"

            outside_cases = [
                "peers/to_out_rel.yaml",
                "peers/to_out_abs.yaml",
                "peers/bounce_rel.yaml",
                "peers/bounce_abs.yaml",
                "peers/bounce_dir/child.yaml",
                "peers/missing_dir/../bounce_rel.yaml",
                "peers/reg.yaml/../bounce_rel.yaml",
                "peers/sym_missing_bounce.yaml",
                "peers/missing_dir/../bounce_dir/child.yaml",
                "peers/dir_alias/reenter_out.yaml",
                "peers/noacc_link/p.yaml",
                "peers/bounce_out_missing.yaml",
                "peers/bounce_out_reg.yaml",
                "peers/bounce_out_noacc.yaml",
                "peers/bounce_dir_out_missing/peer.yaml",
            ]
            for peer_rel in outside_cases:
                entry = {"peer": peer_rel, "file": None, "sha256": None}
                _, outside_flag = svc._resolve_peer_candidate("sim.yaml", entry)
                assert outside_flag, f"expected outside-root for {peer_rel}"
                with pytest.raises(Refused) as exc:
                    svc._ensure_peer_files_in_root("sim.yaml", {"peer_files": [entry]})
                assert (exc.value.status, exc.value.code) == (400, "outside-root")

                active_peer["name"] = peer_rel
                stamp = _compute_inputs_sha256(sha(sim_file.read_bytes()), [(peer_rel, "", "unreadable")])
                with pytest.raises(Refused) as exc:
                    await svc.save_config({"file": "sim.yaml", "text": sim_text, "stamp": stamp})
                assert (exc.value.status, exc.value.code) == (400, "outside-root")
        finally:
            noacc_in.chmod(0o700)
            noacc_out.chmod(0o700)
            await svc.cleanup()

    asyncio.run(scenario())
