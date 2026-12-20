"""vehicle-sil-gui: the thin entry point (console script and `python -m vehicle_sil_gui`).

Standard library only: when a dependency of the server does not import (not installed, too old, a native library
that does not load), it says so in one message on standard error and exits 2, before anything listens, prints a
URL or the ready JSON, opens a browser or starts a launcher. The server itself is cli_app.
"""

from __future__ import annotations

import sys


def main(argv: list[str] | None = None) -> int:
    try:
        from . import cli_app
    except (ImportError, OSError) as e:
        from .preflight import EXIT_USAGE, import_failure
        print(import_failure(e), file=sys.stderr, flush=True)
        return EXIT_USAGE
    return cli_app.main(argv)


def __getattr__(name: str):
    """vehicle_sil_gui.cli.<name> of the server's command line (parse_args, serve, bind, ...): from cli_app."""
    if name.startswith("__"):
        raise AttributeError(name)
    from . import cli_app
    return getattr(cli_app, name)


if __name__ == "__main__":
    sys.exit(main())
