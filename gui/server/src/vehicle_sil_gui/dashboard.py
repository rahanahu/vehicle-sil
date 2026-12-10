"""The dashboard file next to a configuration (<name>.dashboard.yaml): read it safely, check its shape, and give
the screen plain JSON; and the panel modules it names (panels/*.js, *.mjs), which the server serves.

Reading: at most MAX_FILE_BYTES; shared vehicle-sil YAML 1.2 Core contract parser (no anchors/aliases, no
explicit tags, single document); nesting is limited (MAX_DEPTH), so is the number of nodes (MAX_NODES); keys
must not repeat. Whether a variable exists and whether a widget fits it is checked by the screen against the
run's variables (it knows them; this server does not when no run is going).

Format version 2 (gui/protocol/dashboard.schema.json, "Dashboard files" in docs/gui-screens.md):

    vehicle_sil_dashboard: 2
    title: Engine bench                      # optional
    panels: [panels/rpm-bar.js]              # optional: modules that define the panels' custom elements
    sections:
      - title: Engine
        collapsed: false                     # optional
        items:
          - variable: Engine.engine.throttle # <participant>.<variable>: up to the first '.' is the participant
            widget: slider                   # optional (the default widget of the variable)
            label: Throttle                  # optional
            options: {step: 5}               # optional, per widget
          - panel: rpm-bar                   # a custom element defined by one of the panels
            variables: [Engine.engine.speed] # optional
            options: {max: 4000}             # optional
          - auto: Engine                     # the participant's variables not placed elsewhere in the file
"""

from __future__ import annotations

import math
import re
from urllib.parse import quote
from dataclasses import dataclass, field
from pathlib import Path

from vehicle_sil_control.yaml_contract import (
    JS_MAX_SAFE_INT,
    YamlContractError,
    YamlNode,
    is_safe_js_int,
    parse_yaml,
)

from .paths import ConfigFile, ConfigRoot, PathRejected
from .project import load_project

FORMAT = 2
LEGACY_FORMATS = (1,)
SUFFIX = ".dashboard.yaml"
MAX_FILE_BYTES = 256 * 1024
MAX_DEPTH = 16  # nested mappings and sequences
MAX_NODES = 50_000  # scalars, mappings and sequences in all
MAX_SECTIONS = 200
MAX_ITEMS = 2000  # in all sections
MAX_PANELS = 16
MAX_PANEL_VARIABLES = 64
MAX_TEXT = 1024  # characters of a title, a label, a name
MAX_ERRORS = 50
MODULE_SUFFIXES = (".js", ".mjs")
MAX_MODULE_BYTES = 1024 * 1024
PANELS_DIR = "panels"
SPANS = ("normal", "wide", "full")
# A custom element name (ASCII only): a lowercase letter first, and a hyphen.
ELEMENT_NAME = re.compile(r"^[a-z][a-z0-9._]*-[a-z0-9._-]*$")
# The shape of a widget kind's name (which kinds there are, the screen knows: it says so in place).
WIDGET_NAME = re.compile(r"^[a-z][a-z0-9-]*$")


class DashboardError(Exception):
    """One mistake in the file: where (line and column from 1, the place in the data) and what to do."""

    def __init__(self, line: int, column: int, at: str, message: str):
        super().__init__(message)
        self.line, self.column, self.at, self.message = line, column, at, message

    def to_json(self) -> dict:
        return {"line": self.line, "column": self.column, "at": self.at, "message": self.message}


@dataclass
class Result:
    """What GET api/dashboard answers: the file's place, whether it exists, its errors, or its contents."""
    path: str
    found: bool = False
    dashboard: dict | None = None
    errors: list[DashboardError] = field(default_factory=list)

    def to_json(self, config: str) -> dict:
        return {"file": config, "path": self.path, "found": self.found,
                "errors": [e.to_json() for e in self.errors], "dashboard": self.dashboard}


def dashboard_path(config: ConfigFile, root: ConfigRoot | None = None) -> str:
    """The root-relative name of a configuration's dashboard file.

    When `root` is given and `vehicle-sil.yaml` specifies `paths.dashboard`, returns that configured
    root-relative path; otherwise falls back to `<name>.dashboard.yaml` next to `config`.
    """
    if root is not None:
        project = load_project(root)
        if project is not None and project.dashboard is not None:
            return project.dashboard
    directory, _, name = config.relative.rpartition("/")
    stem = name.rsplit(".", 1)[0]
    return f"{directory}/{stem}{SUFFIX}" if directory else f"{stem}{SUFFIX}"


def module_path(root: ConfigRoot, relative: object) -> Path:
    """A panel module that may be served: a .js or .mjs file in a directory named panels under the root (also
    after following links), at most MAX_MODULE_BYTES. Raises PathRejected otherwise."""
    parts = root.parts(relative)
    if any(p.startswith(".") for p in parts):
        raise PathRejected("invalid-path", f"{relative!r} has a part that starts with '.': panel modules and their "
                                           "directories are not hidden files")
    if not parts[-1].lower().endswith(MODULE_SUFFIXES):
        raise PathRejected("not-a-module", f"{relative!r} is not a .js or .mjs file")
    places = [i for i, p in enumerate(parts[:-1]) if p == PANELS_DIR]
    if not places:
        raise PathRejected("not-a-module", f"{relative!r} is not in a directory named {PANELS_DIR}: put panel "
                                           f"modules in {PANELS_DIR}/ next to the dashboard file")
    named = root.root / Path(*parts[:places[-1] + 1])
    try:
        directory = named.resolve(strict=True)
        absolute = (root.root / Path(*parts)).resolve(strict=True)
    except (OSError, RuntimeError, ValueError):
        raise PathRejected("file-not-found", f"{relative!r} does not exist under the root ({root.root})") from None
    if directory != named:
        raise PathRejected("outside-root", f"{relative!r}: its {PANELS_DIR} directory, or a directory above it, is "
                                           "a symbolic link: make it a directory of its own")
    if not absolute.is_relative_to(directory):
        raise PathRejected("outside-root", f"{relative!r} leads out of its {PANELS_DIR} directory through a "
                                           "symbolic link: put the module itself there")
    if not absolute.name.lower().endswith(MODULE_SUFFIXES):
        raise PathRejected("not-a-module", f"{relative!r} is a link to {absolute.name}, which is not a .js or "
                                           ".mjs file")
    if not absolute.is_file():
        raise PathRejected("not-a-module", f"{relative!r} is not a regular file")
    if absolute.stat().st_size > MAX_MODULE_BYTES:
        raise PathRejected("too-large", f"{relative!r} is larger than {MAX_MODULE_BYTES // 1024} KiB: a panel "
                                        "module must be smaller")
    return absolute


def read_dashboard(root: ConfigRoot, config: ConfigFile, panel_base: str) -> Result:
    """Reads the dashboard file of a configuration. panel_base: the URL path the panel modules are served under
    (`panels/<key>/`), followed by their root-relative names."""
    relative = dashboard_path(config, root)
    result = Result(relative)
    try:
        absolute = root.resolve(relative)
    except PathRejected as e:
        if e.code == "file-not-found":
            return result
        result.found = True
        result.errors.append(DashboardError(1, 1, "", f"{relative}: {e}"))
        return result
    result.found = True
    try:
        with open(absolute.absolute, "rb") as f:
            data = f.read(MAX_FILE_BYTES + 1)
    except OSError as e:
        result.errors.append(DashboardError(1, 1, "", f"{relative} cannot be read ({e.strerror or e})"))
        return result
    if len(data) > MAX_FILE_BYTES:
        result.errors.append(DashboardError(1, 1, "", f"{relative} is larger than {MAX_FILE_BYTES // 1024} KiB: "
                                                      "a dashboard file must be smaller (use auto: for the rest "
                                                      "of a participant's variables)"))
        return result
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as e:
        result.errors.append(DashboardError(1, 1, "", f"{relative} is not UTF-8 (byte {e.start}): save it as "
                                                      "UTF-8"))
        return result
    try:
        node = parse_yaml(
            text,
            source=relative,
            max_bytes=MAX_FILE_BYTES,
            max_depth=MAX_DEPTH,
            max_nodes=MAX_NODES,
            max_scalar_length=MAX_TEXT,
        )
    except YamlContractError as e:
        result.errors.append(DashboardError(e.line, e.column, e.path, f"[{e.code}] {e.message}"))
        return result
    checker = _Checker(root, relative.rpartition("/")[0], panel_base)
    dashboard = checker.top(node)
    result.errors = checker.errors
    if not checker.errors:
        result.dashboard = dashboard
    return result


# ------------------------------------------------------------ the shape


class _Stop(Exception):
    """Too many errors: stop looking."""


class _Checker:
    def __init__(self, root: ConfigRoot, directory: str, panel_base: str):
        self.root = root
        self.directory = directory  # of the dashboard file, root-relative ('' at the root)
        self.panel_base = panel_base
        self.errors: list[DashboardError] = []
        self.items = 0

    def error(self, node: YamlNode, at: str, message: str) -> None:
        self.errors.append(DashboardError(node.line, node.column, at, message))
        if len(self.errors) >= MAX_ERRORS:
            raise _Stop

    # -- pieces

    def mapping(self, node: YamlNode, at: str, keys: dict[str, bool], what: str) -> dict[str, YamlNode] | None:
        """The keys of a mapping (keys: name -> required). Reports unknown and missing keys."""
        if node.kind != "mapping":
            self.error(
                node,
                at,
                f"[yaml-type] {what} must be a mapping (key: value lines), found {node.kind}; "
                f"its keys: {', '.join(keys)}",
            )
            return None
        key_nodes: dict[str, YamlNode] = node.keys or {}
        found: dict[str, YamlNode] = {}
        for key, value_node in node.value.items():
            here = f"{at}.{key}" if at else key
            if key not in keys:
                key_node = key_nodes.get(key, node)
                self.error(key_node, here, f"unknown key {key!r} in {what}: the keys here are {', '.join(keys)}")
                continue
            found[key] = value_node
        for key, required in keys.items():
            if required and key not in found:
                self.error(node, at, f"{what} has no {key}: add it")
        return found

    def text(self, node: YamlNode, at: str, what: str) -> str | None:
        if node.kind != "string" or not node.value.strip():
            self.error(
                node,
                at,
                f"[yaml-type] {what} must be a non-empty text, found {node.kind} {node.raw!r} "
                "(put it in quotes if it looks like a number, boolean, or null)",
            )
            return None
        value: str = node.value
        if len(value) > MAX_TEXT or "\x00" in value:
            self.error(node, at, f"{what} is longer than {MAX_TEXT} characters or has a NUL: shorten it")
            return None
        return value

    def sequence(self, node: YamlNode, at: str, what: str, limit: int) -> list[YamlNode]:
        if node.kind != "sequence":
            self.error(node, at, f"[yaml-type] {what} must be a list (lines that start with '- '), found {node.kind}")
            return []
        if len(node.value) > limit:
            self.error(node, at, f"{what} has {len(node.value)} entries; at most {limit}")
            return []
        return node.value

    def variable(self, node: YamlNode, at: str) -> dict | None:
        value = self.text(node, at, "a variable")
        if value is None:
            return None
        peer, dot, name = value.partition(".")
        if not dot or not peer or not name:
            self.error(node, at, f"{value!r} is not <participant>.<variable>: write the participant's name, a '.', "
                                 "and the variable's name (Engine.engine.speed)")
            return None
        return {"peer": peer, "name": name}

    def plain(self, node: YamlNode, at: str) -> object:
        """Options: JSON values (safe JS integers, finite reals, text, true/false, null, lists, mappings)."""
        if node.kind == "null":
            return None
        if node.kind in ("bool", "string"):
            return node.value
        if node.kind == "int":
            if not is_safe_js_int(node.value):
                self.error(
                    node,
                    at,
                    f"[yaml-number-range] integer {node.raw} exceeds JavaScript safe integer range "
                    f"(±{JS_MAX_SAFE_INT}): quote it as \"{node.raw}\" to pass an exact string",
                )
                return None
            return node.value
        if node.kind == "real":
            if not math.isfinite(node.value):
                self.error(node, at, "[yaml-number-range] not a finite number: write a finite number")
                return None
            return node.value
        if node.kind == "sequence":
            return [self.plain(v, f"{at}[{i}]") for i, v in enumerate(node.value)]
        if node.kind == "mapping":
            out: dict[str, object] = {}
            for key, value_node in node.value.items():
                out[key] = self.plain(value_node, f"{at}.{key}")
            return out
        self.error(node, at, f"[yaml-type] {node.kind} is not a JSON value: put it in quotes")
        return None

    def options(self, node: YamlNode, at: str) -> dict:
        if node.kind != "mapping":
            self.error(node, at, f"[yaml-type] options must be a mapping (name: value), found {node.kind}")
            return {}
        value = self.plain(node, at)
        return value if isinstance(value, dict) else {}

    def span(self, node: YamlNode, at: str) -> str | None:
        if node.kind == "string" and node.value in SPANS:
            return node.value
        self.error(
            node,
            at,
            f"span must be one of {', '.join(SPANS)}, found {node.kind} {node.raw!r}",
        )
        return None

    # -- the file

    def top(self, node: YamlNode) -> dict | None:
        try:
            return self._top(node)
        except _Stop:
            return None
        except DashboardError as e:
            self.errors.append(e)
            return None

    def _top(self, node: YamlNode) -> dict | None:
        if node.kind == "null" and node.raw == "":
            self.errors.append(DashboardError(1, 1, "", f"the file is empty: start it with vehicle_sil_dashboard: "
                                                        f"{FORMAT} and sections:"))
            return None
        keys = self.mapping(node, "", {"vehicle_sil_dashboard": True, "title": False, "panels": False,
                                       "sections": True}, "the dashboard file")
        if keys is None:
            return None
        if "vehicle_sil_dashboard" in keys:
            version_node = keys["vehicle_sil_dashboard"]
            if version_node.kind != "int":
                self.error(
                    version_node,
                    "vehicle_sil_dashboard",
                    f"[yaml-format-version] vehicle_sil_dashboard must be integer {FORMAT}, found "
                    f"{version_node.kind} {version_node.raw!r}: this GUI server reads format {FORMAT} "
                    f"(write vehicle_sil_dashboard: {FORMAT})",
                )
            elif version_node.value in LEGACY_FORMATS:
                self.error(
                    version_node,
                    "vehicle_sil_dashboard",
                    f"[yaml-format-version] legacy format vehicle_sil_dashboard: {version_node.value} is not "
                    f"supported (this GUI server reads format {FORMAT}); run python3 -m vehicle_sil_control migrate-check to "
                    f"check for value or type changes before upgrading",
                )
            elif version_node.value != FORMAT:
                self.error(
                    version_node,
                    "vehicle_sil_dashboard",
                    f"[yaml-format-version] vehicle_sil_dashboard is {version_node.value!r}: this GUI server "
                    f"reads format {FORMAT} (write vehicle_sil_dashboard: {FORMAT})",
                )
        title = self.text(keys["title"], "title", "title") if "title" in keys else None
        panels = self.panels(keys["panels"]) if "panels" in keys else []
        sections = []
        if "sections" in keys:
            for i, s in enumerate(self.sequence(keys["sections"], "sections", "sections", MAX_SECTIONS)):
                section = self.section(s, f"sections[{i}]", bool(panels))
                if section is not None:
                    sections.append(section)
        return {"title": title, "panels": panels, "sections": sections}

    def panels(self, node: YamlNode) -> list[dict]:
        panels = []
        for i, entry in enumerate(self.sequence(node, "panels", "panels", MAX_PANELS)):
            at = f"panels[{i}]"
            module = self.text(entry, at, "a panel module")
            if module is None:
                continue
            parts = module.split("/")
            if (len(parts) < 2 or parts[0] != PANELS_DIR or any(p in ("", ".", "..") for p in parts)
                    or any(c in module for c in "\\:")):
                self.error(entry, at, f"{module!r} is not a path in {PANELS_DIR}/: put the module in the "
                                      f"{PANELS_DIR} directory next to the dashboard file and write "
                                      f"{PANELS_DIR}/<name>.js (with /, no '..', no ':')")
                continue
            relative = f"{self.directory}/{module}" if self.directory else module
            try:
                module_path(self.root, relative)
            except PathRejected as e:
                self.error(entry, at, str(e))
                continue
            # Each part percent-encoded: a '#', '?' or '%' in a directory's name stays part of the path
            panels.append({"module": module,
                           "url": self.panel_base + "/".join(quote(p, safe="") for p in relative.split("/"))})
        return panels

    def section(self, node: YamlNode, at: str, has_panels: bool) -> dict | None:
        keys = self.mapping(node, at, {"title": True, "collapsed": False, "span": False, "items": True}, "a section")
        if keys is None:
            return None
        title = self.text(keys["title"], f"{at}.title", "title") if "title" in keys else None
        collapsed = False
        if "collapsed" in keys:
            cnode = keys["collapsed"]
            if cnode.kind == "bool":
                collapsed = cnode.value
            else:
                self.error(
                    cnode,
                    f"{at}.collapsed",
                    f"[yaml-type] expected boolean, found {cnode.kind} {cnode.raw!r}: collapsed must be "
                    "true or false (or omit collapsed to default to false)",
                )
        span = self.span(keys["span"], f"{at}.span") if "span" in keys else None
        items = []
        if "items" in keys:
            for i, item_node in enumerate(self.sequence(keys["items"], f"{at}.items", "items", MAX_ITEMS)):
                self.items += 1
                if self.items > MAX_ITEMS:
                    self.error(item_node, f"{at}.items[{i}]", f"more than {MAX_ITEMS} items in all: use auto: for "
                                                              "the rest of a participant's variables")
                    break
                item = self.item(item_node, f"{at}.items[{i}]", has_panels)
                if item is not None:
                    items.append(item)
        out: dict[str, object] = {"title": title, "collapsed": collapsed, "items": items}
        if span is not None:
            out["span"] = span
        return out

    def item(self, node: YamlNode, at: str, has_panels: bool) -> dict | None:
        kinds = ("variable", "panel", "auto")
        if node.kind != "mapping":
            self.error(node, at, f"[yaml-type] an item must be a mapping with one of variable:, panel: or auto:, found {node.kind}")
            return None
        given = [k for k in node.value if k in kinds]
        if len(given) != 1:
            self.error(node, at, "an item has exactly one of variable: (a widget), panel: (a panel of your own) "
                                 f"or auto: (the rest of a participant's variables); this one has "
                                 f"{', '.join(given) or 'none'}")
            return None
        kind = given[0]
        if kind == "variable":
            keys = self.mapping(
                node,
                at,
                {"variable": True, "widget": False, "label": False, "span": False, "options": False},
                "a variable item",
            )
            if keys is None:
                return None
            ref = self.variable(keys["variable"], f"{at}.variable")
            widget = self.text(keys["widget"], f"{at}.widget", "widget") if "widget" in keys else None
            if widget is not None and not WIDGET_NAME.match(widget):
                self.error(keys["widget"], f"{at}.widget", f"{widget!r} is not the name of a widget (value, number, "
                                                           "slider, switch, lamp, select, graph)")
                widget = None
            label = self.text(keys["label"], f"{at}.label", "label") if "label" in keys else None
            span = self.span(keys["span"], f"{at}.span") if "span" in keys else None
            options = self.options(keys["options"], f"{at}.options") if "options" in keys else {}
            if ref is None:
                return None
            out_var: dict[str, object] = {"variable": ref, "widget": widget, "label": label, "options": options}
            if span is not None:
                out_var["span"] = span
            return out_var
        if kind == "panel":
            keys = self.mapping(
                node,
                at,
                {"panel": True, "label": False, "span": False, "options": False, "variables": False},
                "a panel item",
            )
            if keys is None:
                return None
            name = self.text(keys["panel"], f"{at}.panel", "panel")
            if name is not None and not ELEMENT_NAME.match(name):
                self.error(keys["panel"], f"{at}.panel", f"{name!r} is not a custom element name: lowercase "
                                                         "letters, digits, '.', '_' and a '-' (rpm-bar)")
                name = None
            if name is not None and not has_panels:
                self.error(keys["panel"], f"{at}.panel", f"panel {name!r}: list the module that defines it under "
                                                         f"panels: at the top ({PANELS_DIR}/{name}.js)")
            label = self.text(keys["label"], f"{at}.label", "label") if "label" in keys else None
            span = self.span(keys["span"], f"{at}.span") if "span" in keys else None
            options = self.options(keys["options"], f"{at}.options") if "options" in keys else {}
            variables = []
            if "variables" in keys:
                for i, v in enumerate(self.sequence(keys["variables"], f"{at}.variables", "variables",
                                                    MAX_PANEL_VARIABLES)):
                    ref = self.variable(v, f"{at}.variables[{i}]")
                    if ref is not None:
                        variables.append(ref)
            if name is None:
                return None
            out_panel: dict[str, object] = {
                "panel": name,
                "label": label,
                "options": options,
                "variables": variables,
            }
            if span is not None:
                out_panel["span"] = span
            return out_panel
        keys = self.mapping(node, at, {"auto": True}, "an auto item")
        if keys is None:
            return None
        peer = self.text(keys["auto"], f"{at}.auto", "auto (a participant's name)")
        return None if peer is None else {"auto": peer}
