"""The dashboard file (<configuration>.dashboard.yaml): its reading, its shape errors with their lines, and the
panel modules the server serves (only with the panel key, only from a panels directory under the root)."""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

import pytest
from yarl import URL
from conftest import CONFIGS, REPOSITORY, Client, gui_server, run_async
from vehicle_sil_gui import dashboard
from vehicle_sil_gui.paths import ConfigRoot, PathRejected

EXAMPLE = REPOSITORY / "examples" / "ecu_main"
SYMLINKS = sys.platform != "win32"


def read(root: Path, text: str | bytes, config: str = "simulation.yaml") -> dashboard.Result:
    """Writes the dashboard file of `config` (which must exist under root) and reads it."""
    path = root / dashboard.dashboard_path(ConfigRoot(root).resolve(config))
    path.write_bytes(text if isinstance(text, bytes) else text.encode())
    r = ConfigRoot(root)
    return dashboard.read_dashboard(r, r.resolve(config), "panels/KEY/")


@pytest.fixture
def root(tmp_path: Path) -> Path:
    root = tmp_path / "root"
    root.mkdir()
    shutil.copy(CONFIGS / "simulation.yaml", root / "simulation.yaml")
    shutil.copytree(EXAMPLE / "panels", root / "panels")
    return root


def errors(result: dashboard.Result) -> list[tuple[int, str]]:
    return [(e.line, e.message) for e in result.errors]


def test_the_example_is_read(root: Path) -> None:
    result = read(root, (EXAMPLE / "simulation.dashboard.yaml").read_text())
    assert result.found and not result.errors, errors(result)
    d = result.dashboard
    assert d["title"] == "Engine and dashboard"
    assert d["panels"] == [{"module": "panels/rpm-bar.js", "url": "panels/KEY/panels/rpm-bar.js"}]
    engine = d["sections"][0]["items"]
    assert engine[0] == {"variable": {"peer": "Engine", "name": "engine.throttle"}, "widget": "slider",
                         "label": "Throttle", "options": {"step": 5}}
    assert engine[2]["panel"] == "rpm-bar" and engine[2]["variables"] == [{"peer": "Engine", "name": "engine.speed"}]
    assert engine[3] == {"auto": "Engine"}


def test_no_file_is_not_an_error(root: Path) -> None:
    r = ConfigRoot(root)
    result = dashboard.read_dashboard(r, r.resolve("simulation.yaml"), "panels/KEY/")
    assert (result.found, result.errors, result.dashboard, result.path) == (False, [], None,
                                                                            "simulation.dashboard.yaml")


def test_the_url_of_a_module_is_encoded(root: Path) -> None:
    (root / "a#b?c%d").mkdir()
    shutil.copy(root / "simulation.yaml", root / "a#b?c%d" / "sim.yaml")
    shutil.copytree(root / "panels", root / "a#b?c%d" / "panels")
    result = read(root, "vehicle_sil_dashboard: 2\npanels: [panels/rpm-bar.js]\nsections: []\n", "a#b?c%d/sim.yaml")
    assert result.dashboard["panels"][0]["url"] == "panels/KEY/a%23b%3Fc%25d/panels/rpm-bar.js"


def test_a_configuration_in_a_directory(root: Path) -> None:
    (root / "sub").mkdir()
    shutil.copy(root / "simulation.yaml", root / "sub" / "bench.yml")
    shutil.copytree(root / "panels", root / "sub" / "panels")
    result = read(root, "vehicle_sil_dashboard: 2\npanels: [panels/rpm-bar.js]\nsections: []\n", "sub/bench.yml")
    assert result.path == "sub/bench.dashboard.yaml" and not result.errors
    assert result.dashboard["panels"][0]["url"] == "panels/KEY/sub/panels/rpm-bar.js"


@pytest.mark.parametrize("text, line, words", [
    ("sections: []\n", 1, "has no vehicle_sil_dashboard"),
    ("vehicle_sil_dashboard: 1\nsections: []\n", 1, "vehicle_sil_control migrate-check"),
    ("vehicle_sil_dashboard: 3\nsections: []\n", 1, "reads format 2"),
    ("vehicle_sil_dashboard: 2.0\nsections: []\n", 1, "must be integer 2"),
    ("vehicle_sil_dashboard: 1.0\nsections: []\n", 1, "must be integer 2"),
    ("vehicle_sil_dashboard: true\nsections: []\n", 1, "must be integer 2"),
    ("vehicle_sil_dashboard: '2'\nsections: []\n", 1, "must be integer 2"),
    ("vehicle_sil_dashboard: 2\nsections: []\ncolour: red\n", 3, "unknown key 'colour'"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: speed\n", 5,
     "is not <participant>.<variable>"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        auto: E\n", 5,
     "exactly one of variable"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        widjet: graph\n",
     6, "unknown key 'widjet'"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    collapsed: yes please\n    items: []\n", 4,
     "true or false"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    collapsed: on\n    items: []\n", 4,
     "expected boolean, found string"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    collapsed: null\n    items: []\n", 4,
     "expected boolean, found null"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    collapsed:\n    items: []\n", 4,
     "expected boolean, found null"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    title: B\n    items: []\n", 4, "duplicate key 'title'"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: 12\n    items: []\n", 3, "put it in quotes"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - panel: gauge\n", 5,
     "not a custom element name"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - panel: my-gauge\n", 5,
     "list the module that defines it under panels:"),
    ("vehicle_sil_dashboard: 2\npanels: [panels/missing.js]\nsections: []\n", 2, "does not exist"),
    ("vehicle_sil_dashboard: 2\npanels: [../panels/rpm-bar.js]\nsections: []\n", 2, "is not a path in panels/"),
    ("vehicle_sil_dashboard: 2\npanels: [panels/../simulation.yaml]\nsections: []\n", 2, "is not a path in panels/"),
    ("vehicle_sil_dashboard: 2\npanels: ['panels/c:x.js']\nsections: []\n", 2, "is not a path in panels/"),
    ("vehicle_sil_dashboard: 2\npanels: [panels/readme.txt]\nsections: []\n", 2, "not a .js or .mjs file"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        options:\n"
     "          step: .inf\n", 7, "non-finite float"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        options:\n"
     "          v: 010\n", 7, "yaml-number-spelling"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        options:\n"
     "          id: 9007199254740992\n", 7, "safe integer range"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        options:\n"
     "          nested: [1, { deep: -9007199254740992 }]\n", 7, "safe integer range"),
    ("vehicle_sil_dashboard: 2\nsections: [\n", 3, "yaml-syntax"),
    ("vehicle_sil_dashboard: 2\nsections: []\n---\nmore: 1\n", 3, "second document"),
    ("%YAML 1.1\n---\nvehicle_sil_dashboard: 2\nsections: []\n", 1, "yaml-version"),
    ("vehicle_sil_dashboard: 2\ntitle: !!python/object:os.system x\nsections: []\n", 2, "explicit YAML tag"),
    ("vehicle_sil_dashboard: 2\ntitle: !!str hello\nsections: []\n", 2, "explicit YAML tag"),
    ("", 1, "the file is empty"),
    ("vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        widget: Graph!\n",
     6, "is not the name of a widget"),
    # an integer of thousands of digits (Python refuses to convert it) and any long value: an error, not a 500
    ("vehicle_sil_dashboard: " + "9" * 5000 + "\nsections: []\n", 1, "maximum length of 1024"),
    ("vehicle_sil_dashboard: 2\ntitle: " + "x" * 1100 + "\nsections: []\n", 2, "maximum length of 1024"),
    ("- a\n- b\n", 1, "must be a mapping"),
])
def test_mistakes_say_the_line_and_what_to_do(root: Path, text: str, line: int, words: str) -> None:
    (root / "panels" / "readme.txt").write_text("x")
    result = read(root, text)
    assert result.found and result.dashboard is None
    assert any(e.line == line and words in e.message for e in result.errors), errors(result)


def test_every_mistake_is_listed(root: Path) -> None:
    result = read(root, "vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: x\n"
                        "      - variable: E.y\n        colour: red\n  - items: []\n")
    assert [line for line, _ in errors(result)] == [5, 7, 8]
    assert result.errors[0].at == "sections[0].items[0].variable"


def test_the_reading_is_bounded(root: Path) -> None:
    # Aliases and anchors (a few lines can expand to billions of values) are refused, not expanded.
    bomb = "a: &a [x, x, x, x, x, x, x, x, x]\n" + "".join(
        f"{chr(98 + i)}: &{chr(98 + i)} [*{chr(97 + i)}, *{chr(97 + i)}, *{chr(97 + i)}, *{chr(97 + i)}]\n"
        for i in range(10))
    assert "anchor" in read(root, "vehicle_sil_dashboard: 2\n" + bomb).errors[0].message
    deep = "vehicle_sil_dashboard: 2\nsections: " + "[" * 5000 + "]" * 5000 + "\n"
    assert "maximum depth" in read(root, deep).errors[0].message
    many = "vehicle_sil_dashboard: 2\nsections: [" + "1," * 60_000 + "1]\n"
    assert "maximum of 50000 nodes" in read(root, many).errors[0].message
    large = "vehicle_sil_dashboard: 2\n" + "# " + "x" * dashboard.MAX_FILE_BYTES + "\nsections: []\n"
    assert "larger than 256 KiB" in read(root, large).errors[0].message
    assert "not UTF-8" in read(root, b"vehicle_sil_dashboard: 2\ntitle: \xff\nsections: []\n").errors[0].message
    items = "".join(f"      - variable: E.v{i}\n" for i in range(dashboard.MAX_ITEMS + 1))
    result = read(root, f"vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n{items}")
    assert "at most 2000" in result.errors[0].message


def test_yaml_12_core_contract_options_and_unicode_columns(root: Path) -> None:
    doc = (
        "%YAML 1.2\n"
        "---\n"
        "vehicle_sil_dashboard: 2\n"
        "title: on\n"
        "sections:\n"
        "  - title: off\n"
        "    collapsed: True\n"
        "    items:\n"
        "      - variable: Engine.engine.speed\n"
        "        options:\n"
        "          w_on: on\n"
        "          w_off: off\n"
        "          w_yes: yes\n"
        "          w_no: no\n"
        "          b_true: true\n"
        "          b_cap: True\n"
        "          i_hex: 0x0A\n"
        "          i_plus: +5\n"
        "          r_dot: .5\n"
        "          r_exp: 1e3\n"
        "          n_null: null\n"
        "          n_tilde: ~\n"
        "          n_empty:\n"
        "          s_date: 2026-01-01\n"
        "          s_sexag: 1:10\n"
        "          s_010: \"010\"\n"
        "          s_true: \"true\"\n"
        "          safe_pos: 9007199254740991\n"
        "          safe_neg: -9007199254740991\n"
        "          big_str: \"9007199254740993\"\n"
    )
    res = read(root, doc)
    assert res.found and not res.errors and res.dashboard is not None, errors(res)
    assert res.dashboard["title"] == "on"
    sec = res.dashboard["sections"][0]
    assert sec["title"] == "off" and sec["collapsed"] is True
    opts = sec["items"][0]["options"]
    assert opts == {
        "w_on": "on",
        "w_off": "off",
        "w_yes": "yes",
        "w_no": "no",
        "b_true": True,
        "b_cap": True,
        "i_hex": 10,
        "i_plus": 5,
        "r_dot": 0.5,
        "r_exp": 1000.0,
        "n_null": None,
        "n_tilde": None,
        "n_empty": None,
        "s_date": "2026-01-01",
        "s_sexag": "1:10",
        "s_010": "010",
        "s_true": "true",
        "safe_pos": 9007199254740991,
        "safe_neg": -9007199254740991,
        "big_str": "9007199254740993",
    }
    assert type(opts["r_exp"]) is float
    assert type(opts["i_hex"]) is int
    assert type(opts["b_true"]) is bool

    # Without %YAML 1.2 directive produces identical dashboard output
    res_plain = read(root, doc.removeprefix("%YAML 1.2\n---\n"))
    assert res_plain.dashboard == res.dashboard

    # 1-based Unicode scalar column on a line containing CJK + emoji
    bad_col = (
        "vehicle_sil_dashboard: 2\n"
        "sections:\n"
        "  - title: A\n"
        "    items:\n"
        "      - variable: E.x\n"
        "        options: { 漢字🚀: 010 }\n"
    )
    res_col = read(root, bad_col)
    assert not res_col.dashboard and len(res_col.errors) == 1
    # "        options: { 漢字🚀: " is 24 Unicode scalars -> 010 starts at column 25
    assert (res_col.errors[0].line, res_col.errors[0].column) == (6, 25)
    assert "yaml-number-spelling" in res_col.errors[0].message


@pytest.mark.skipif(not SYMLINKS, reason="symbolic links")
def test_links_out_of_the_root_are_not_read(tmp_path: Path, root: Path) -> None:
    secret = tmp_path / "secret.yaml"
    secret.write_text("vehicle_sil_dashboard: 2\nsections: []\ntitle: secret\n")
    os.symlink(secret, root / "simulation.dashboard.yaml")
    r = ConfigRoot(root)
    result = dashboard.read_dashboard(r, r.resolve("simulation.yaml"), "panels/KEY/")
    assert result.found and result.dashboard is None and "outside the root" in result.errors[0].message


def test_module_paths(tmp_path: Path, root: Path) -> None:
    r = ConfigRoot(root)
    assert dashboard.module_path(r, "panels/rpm-bar.js") == (root / "panels" / "rpm-bar.js").resolve()
    (root / "panels" / "lib").mkdir()
    (root / "panels" / "lib" / "util.mjs").write_text("export const x = 1;\n")
    assert dashboard.module_path(r, "panels/lib/util.mjs").name == "util.mjs"
    (root / "panels" / ".hidden.js").write_text("x")
    (root / "panels" / "notes.txt").write_text("x")
    (root / "loose.js").write_text("x")
    (root / "panels" / "big.js").write_bytes(b"x" * (dashboard.MAX_MODULE_BYTES + 1))
    refused = ["../secret.js", "panels/../loose.js", "loose.js", "panels/.hidden.js", "panels/notes.txt",
               "panels/big.js", "panels/missing.js", "/etc/passwd.js", "C:/x/panels/a.js", "panels/a:b.js",
               "panels\\rpm-bar.js", "panels/rpm-bar.js\x00.txt", "panels/" + "x" * 2000 + ".js", "", None]
    if SYMLINKS:
        outside = tmp_path / "outside.js"
        outside.write_text("x")
        os.symlink(outside, root / "panels" / "out.js")
        os.symlink(root / "loose.js", root / "panels" / "up.js")  # in the root, but out of panels/
        os.symlink(tmp_path, root / "other")
        (tmp_path / "panels").mkdir(exist_ok=True)
        (tmp_path / "panels" / "a.js").write_text("x")
        os.symlink(root / "panels" / "notes.txt", root / "panels" / "notes.js")
        os.symlink(root / "panels" / "rpm-bar.js", root / "panels" / "code.txt")  # the name asked for counts too
        refused += ["panels/out.js", "panels/up.js", "other/panels/a.js", "panels/notes.js", "panels/code.txt"]
        # a panels directory that is a link, even to a directory in the root
        (root / "real").mkdir()
        (root / "real" / "x.js").write_text("x")
        (root / "sub").mkdir()
        os.symlink(root / "real", root / "sub" / "panels")
        os.symlink(root / "sub", root / "linked")
        (root / "sub" / "own").mkdir()
        (root / "sub" / "own" / "panels").mkdir()
        (root / "sub" / "own" / "panels" / "y.js").write_text("y")
        refused += ["sub/panels/x.js", "linked/own/panels/y.js"]
        assert dashboard.module_path(r, "sub/own/panels/y.js").name == "y.js"
    for path in refused:
        with pytest.raises(PathRejected):
            dashboard.module_path(r, path)


def test_the_server_serves_the_file_and_its_panels(tmp_path: Path, root: Path) -> None:
    shutil.copy(EXAMPLE / "simulation.dashboard.yaml", root / "simulation.dashboard.yaml")
    (root / "panels" / "notes.txt").write_text("not served")
    with gui_server(tmp_path, root=root) as gui:
        async def main(c: Client) -> None:
            status, body = await c.get("api/dashboard?file=simulation.yaml")
            assert status == 200 and body["found"] and not body["errors"], body
            url = body["dashboard"]["panels"][0]["url"]
            key = url.split("/")[1]
            assert url == f"panels/{key}/panels/rpm-bar.js" and key not in gui.token and gui.token not in url
            # The module: JavaScript, never sniffed, the same CSP; no token needed (an import has no header)
            async with c.http.get(f"{gui.base}/{url}") as r:
                assert r.status == 200
                assert r.headers["Content-Type"] == "text/javascript; charset=utf-8"
                assert r.headers["X-Content-Type-Options"] == "nosniff"
                assert r.headers["Cross-Origin-Resource-Policy"] == "same-origin"  # no <script src> from elsewhere
                assert r.headers["Cache-Control"] == "no-store"
                assert "script-src 'self'" in r.headers["Content-Security-Policy"]
                assert await r.read() == (root / "panels" / "rpm-bar.js").read_bytes()
            # Not without the key, not with a wrong one, not other files, not out of panels/
            for path in (f"panels/{key}x/panels/rpm-bar.js", "panels/wrong/panels/rpm-bar.js",
                         "panels/panels/rpm-bar.js", f"panels/{key}/panels/notes.txt",
                         f"panels/{key}/simulation.yaml", f"panels/{key}/panels/%2e%2e/simulation.yaml",
                         f"panels/{key}/..%2fsimulation.yaml", f"panels/{key}/panels/rpm-bar.js%00.txt", "panels"):
                async with c.http.get(URL(f"{gui.base}/{path}", encoded=True)) as r:
                    assert r.status == 404, path
                    assert "customElements" not in await r.text()
            # Other pages and other hosts: refused before the key is looked at
            async with c.http.get(f"{gui.base}/{url}", headers={"Origin": "http://evil.example"}) as r:
                assert r.status == 403
            async with c.http.get(f"{gui.base}/{url}", headers={"Host": "evil.example"}) as r:
                assert r.status == 403
            # The file of a configuration: the token, and the same path checks as api/check
            async with c.http.get(f"{gui.base}/api/dashboard?file=simulation.yaml") as r:
                assert r.status == 401
            for file, code in (("../x.yaml", "outside-root"), ("missing.yaml", "file-not-found"),
                               ("panels/rpm-bar.js", "not-a-configuration"), ("", "invalid-path")):
                status, body = await c.get(f"api/dashboard?file={file}")
                assert body["error"]["code"] == code, (file, body)
            status, body = await c.get("api/dashboard")
            assert body["error"]["code"] == "invalid-path"
        run_async(main, gui)


def test_a_wrong_url_under_panels_is_not_the_screen(tmp_path: Path) -> None:
    with gui_server(tmp_path) as gui:
        async def main(c: Client) -> None:
            async with c.http.get(f"{gui.base}/panels/x") as r:
                assert r.status == 404
        run_async(main, gui)


def test_the_panel_key_changes_with_each_start(tmp_path: Path, root: Path) -> None:
    shutil.copy(EXAMPLE / "simulation.dashboard.yaml", root / "simulation.dashboard.yaml")
    keys = []
    for _ in range(2):
        with gui_server(tmp_path, root=root) as gui:
            async def main(c: Client) -> str:
                status, body = await c.get("api/dashboard?file=simulation.yaml")
                return body["dashboard"]["panels"][0]["url"].split("/")[1]
            keys.append(run_async(main, gui))
    assert keys[0] != keys[1]


def test_dashboard_optional_span_on_sections_and_items_and_schema_validation(root: Path) -> None:
    import json
    import jsonschema
    import yaml

    schema = json.loads((REPOSITORY / "gui" / "protocol" / "dashboard.schema.json").read_text(encoding="utf-8"))
    jsonschema.Draft202012Validator.check_schema(schema)
    validator = jsonschema.Draft202012Validator(schema)

    text = (
        "vehicle_sil_dashboard: 2\n"
        "title: Span layout\n"
        "panels: [panels/rpm-bar.js]\n"
        "sections:\n"
        "  - title: Wide section\n"
        "    span: wide\n"
        "    items:\n"
        "      - variable: Engine.throttle\n"
        "        span: normal\n"
        "      - panel: rpm-bar\n"
        "        span: full\n"
        "        variables: [Engine.speed]\n"
        "      - variable: Engine.mode\n"
        "  - title: Default section\n"
        "    items:\n"
        "      - auto: Engine\n"
    )
    validator.validate(yaml.safe_load(text))
    result = read(root, text)
    assert result.found and not result.errors, errors(result)
    sec0, sec1 = result.dashboard["sections"]
    assert sec0["span"] == "wide"
    assert sec0["items"][0]["span"] == "normal"
    assert sec0["items"][1]["span"] == "full"
    assert "span" not in sec0["items"][2]
    assert "span" not in sec1

    for bad_text, expected_word in (
        (
            "vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    span: huge\n    items: []\n",
            "span must be one of normal, wide, full",
        ),
        (
            "vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        span: 2\n",
            "span must be one of normal, wide, full",
        ),
        (
            "vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - auto: E\n        span: wide\n",
            "unknown key 'span'",
        ),
    ):
        bad_res = read(root, bad_text)
        assert bad_res.dashboard is None and bad_res.errors, bad_text
        assert any(expected_word in err.message for err in bad_res.errors), errors(bad_res)
