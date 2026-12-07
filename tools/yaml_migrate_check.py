#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Repo-checkout wrapper for ``python3 -m vehicle_sil_control migrate-check``.

The implementation lives in ``python/vehicle_sil_control/yaml_migrate_check.py`` so it
is bundled inside prebuilt tools archives and the ``vehicle-sil-control`` package.
"""

from __future__ import annotations

from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
PYTHON_DIR = ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from vehicle_sil_control.yaml_migrate_check import (  # noqa: E402, F401
    CATEGORY_ORDER,
    FORMAT_HEADERS,
    OWNED_SUFFIXES,
    MigrationFinding,
    detect_file_kind,
    format_report,
    inspect_paths,
    inspect_yaml_text,
    main,
    run_migrate_check,
)

if __name__ == "__main__":
    raise SystemExit(main())
