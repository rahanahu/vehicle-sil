"""The client library, custom elements, baseline CSS, and panel TypeScript definitions served under vsil/.

`npm run build:client` (gui/web) writes `vehicle-sil-gui-client.mjs` and `vehicle-sil-gui-elements.mjs` (plus optional
`vehicle-sil-elements.css` and `panel.d.ts` when staged), served under `vsil/` so a screen without a build step needs
no copy of them.
"""

from __future__ import annotations

from pathlib import Path

PATH = "vsil/"  # where the files are served (relative to the server's URL)
JS = "text/javascript; charset=utf-8"
CSS = "text/css; charset=utf-8"
DTS = "text/plain; charset=utf-8"
REQUIRED_FILES = (
    "vehicle-sil-gui-client.mjs",
    "vehicle-sil-gui-elements.mjs",
)
# The only files served under vsil/, by the name they are asked for (the same as the file's name).
FILES = {
    "vehicle-sil-gui-client.mjs": JS,
    "vehicle-sil-gui-elements.mjs": JS,
    "vehicle-sil-elements.css": CSS,
    "panel.d.ts": DTS,
}
BUILD_COMMAND = "npm ci && npm run build:client"  # in gui/web


def candidates() -> tuple[Path, ...]:
    """Where the files are looked for: packaged with this module (vehicle_sil_gui/client), else build/gui-client of
    the repository, when this module runs from the repository's source tree."""
    here = Path(__file__).resolve().parent
    if len(here.parents) > 3:
        return here / "client", here.parents[3] / "build" / "gui-client"
    return (here / "client",)


def find_dir() -> Path | None:
    """The directory of candidates() that has both core bundles, or None."""
    for candidate in candidates():
        if all((candidate / name).is_file() for name in REQUIRED_FILES):
            return candidate
    return None


def missing_message(*, where: bool = False) -> str:
    """What to do when find_dir() is None. `where` adds the directories that were searched: for the server's own
    log only, never for an answer over HTTP (vsil/ needs no token, and the paths name this computer's directories)."""
    files = f"the client library and the parts ({' and '.join(REQUIRED_FILES)})"
    if where:
        dirs = candidates()
        found = f"are in neither {' nor '.join(map(str, dirs))}" if len(dirs) > 1 else f"are not in {dirs[0]}"
    else:
        found = "are not in this GUI server"
    return (f"{files} {found}: in the repository, run `{BUILD_COMMAND}` in gui/web; in the tools archive, unpack "
            "it again")
