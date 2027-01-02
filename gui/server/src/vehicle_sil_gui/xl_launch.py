"""Server-side Vector XL selection and evidence from a launcher's final run report."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, replace
import hashlib
import os
from pathlib import Path
import re
import stat

from .contracts.connect import ConnectValue, connect_endpoints
from .direct_xl import DirectXlOwner, DirectXlRow
from .launcher import _stat_identity
from .refusal import Refused
from .xl_channels import BridgeReservation, DirectXlSelection, ListedTarget, list_xl_channels


def _executable_version(*paths: Path) -> str:
    """Cover the described SIL executable, paired diagnostic and listing tool together."""
    identities = []
    for path in paths:
        try:
            info = path.stat() if path.is_absolute() else None
        except (OSError, ValueError):
            info = None
        if info is None or not stat.S_ISREG(info.st_mode) or not os.access(path, os.X_OK):
            raise Refused(409, "invalid-executable", "a resolved Vector XL executable is unavailable")
        identity, _ = _stat_identity(info)
        if identity is None:
            raise Refused(409, "invalid-executable", "cannot identify a resolved Vector XL executable")
        identities.append((str(path), identity))
    return hashlib.sha256(ascii(identities).encode()).hexdigest()


@dataclass(frozen=True)
class XlPair:
    row: DirectXlRow
    sil: Path
    direct: Path
    bridge: Path
    executable_version: str

    async def list_channels(self, *, selection_basis: str, timeout_s: float) -> tuple[DirectXlSelection, ...]:
        """The caller re-resolves the approved row and pair at admission, after any awaits."""
        self._check_version()
        choices = await list_xl_channels(self.bridge, cwd=self.bridge.parent, timeout_s=timeout_s,
                                         selection_basis=selection_basis)
        self._check_version()
        return tuple(replace(choice, definition_version=self.row.definition_version,
                             executable_version=self.executable_version) for choice in choices)

    def _check_version(self) -> None:
        if self.executable_version != _executable_version(self.sil, self.direct, self.bridge):
            raise Refused(409, "selection-stale", "Vector XL executables changed, select a channel again")


def resolve_xl_pair(row: DirectXlRow, *, sil: Path, features: list[str],
                    pairs: Iterable[tuple[Path, Path]], bridge: Path | None) -> XlPair:
    """Use the approved, versioned row's live SIL description and server-resolved paths only.

    Pair entries are trusted (SIL, direct) executable paths. Never derive a filename from a
    participant name, search the browser's directory or take an executable from the request.
    """
    if (row.definition_version is None or not isinstance(features, list)
            or not all(isinstance(f, str) for f in features) or "vector-xl-direct" not in features or bridge is None):
        raise Refused(409, "xl-unavailable", "a versioned direct Vector XL diagnostic and bridge are required")
    matches = [direct for source, direct in pairs if source == sil]
    if len(matches) != 1:
        raise Refused(409, "xl-unavailable", "expected one direct Vector XL executable for the selected SIL executable")
    direct, = matches
    return XlPair(row, sil, direct, bridge, _executable_version(sil, direct, bridge))


def _xl_selector(target: str) -> str:
    """Match connect_device_key's optional xl: backend and up to nine decimal digits."""
    match = re.fullmatch(r"(?:xl:)?(virtual|physical):([0-9]{1,9})", target)
    if not match or not 1 <= int(match[2]) <= 64:
        raise ValueError("invalid Vector XL selector")
    return f"{match[1]}:{int(match[2])}"


@dataclass(frozen=True)
class XlBridgePlan:
    """Keep one attempt's network classification with its exact channel reservation."""
    networks: tuple[str, ...]
    batch: BridgeReservation
    other_targets: frozenset[tuple[str, str, str | None]] = frozenset()


def reserve_xl_bridges(
    owner: DirectXlOwner, connect: Mapping[str, ConnectValue], selected: Mapping[str, DirectXlSelection],
    routes: Mapping[tuple[str, str], ListedTarget],
) -> XlBridgePlan | None:
    """Check the original selections against the current server lists and reserve every XL link.

    routes maps (network, target) to the verified target from the server's connections listing
    for this configuration version. Keep the returned plan on the handle across fallback.
    """
    pins: dict[str, DirectXlSelection] = {}
    selectors: set[str] = set()
    other_networks: set[str] = set()
    try:
        for network, side, target in connect_endpoints(connect):
            if not isinstance(network, str) or not network or not isinstance(target, str) or not target:
                raise ValueError("invalid network or target")
            route = routes.get((network, target))
            if route is None or not route.accepts(target):
                raise ValueError("missing verified connection target")
            if route.backend != "xl":
                other_networks.add(network)
                continue
            if side is not None:
                raise ValueError("Vector XL requires a CAN target")
            selector = _xl_selector(target)
            choice = selected.get(network)
            if (not isinstance(choice, DirectXlSelection) or selector != choice.value
                    or selector != f"{choice.target}:{choice.number}" or selector in selectors
                    or [c for c in route.channels if c.value == selector] != [choice]):
                raise ValueError("missing, duplicate or stale selection")
            pins[network] = choice
            selectors.add(selector)
        if pins.keys() != selected.keys():
            raise ValueError("unexpected XL selection")
    except ValueError as exc:
        raise Refused(409, "selection-stale", f"select Vector XL channels again: {exc}", {"mutated": False}) from None
    if not pins:
        return None
    other_targets = set()
    for network in other_networks:
        value = connect[network]
        physical, virtual = (value, None) if isinstance(value, str) else (value.get("physical", "none"),
                                                                         value.get("virtual"))
        other_targets.add((network, physical, virtual))
    try:
        return XlBridgePlan(tuple(pins), owner.reserve_bridge(pins.values()), frozenset(other_targets))
    except Refused as exc:
        if exc.status != 409:
            raise
        raise Refused(409, exc.code, str(exc), {"mutated": False}) from exc


def xl_expectations(plan: XlBridgePlan) -> dict[str, list[int]]:
    """Build request-file expect_xl from the exact keys owned by this attempt."""
    return {name: list(choice.channel_key[1:])
            for name, choice in zip(plan.networks, plan.batch.selections, strict=True)}


def bridge_children_reaped(event: object, *, run_id: str, plan: XlBridgePlan) -> bool:
    """Check the original handle's result before display filtering. Networks follow reservation order.

    Only the holder of that handle and batch may pass this verdict to settle_bridge. A result
    can confirm cleanup even on a failed run. An absent result or a partial report cannot.
    """
    if (not isinstance(run_id, str) or not run_id or not isinstance(event, dict)
            or event.get("event") != "result" or event.get("run") != run_id):
        return False
    report = event.get("result")
    if (not isinstance(report, dict) or type(report.get("vehicle_sil_run")) is not int
            or report["vehicle_sil_run"] != 3 or not isinstance(report.get("outside"), list)
            or not isinstance(report.get("participants"), list)):
        return False
    networks, batch = plan.networks, plan.batch
    if (not isinstance(networks, tuple) or not networks or len(networks) != len(batch.selections)
            or not all(isinstance(n, str) and n for n in networks) or len(set(networks)) != len(networks)):
        return False
    expected = dict(zip(networks, batch.selections, strict=True))
    names: dict[str, str] = {}
    bridges: set[str] = set()
    for link in report["outside"]:
        if not isinstance(link, dict):
            return False
        network, name = link.get("network"), link.get("participant")
        if (not isinstance(network, str) or not network or network in names
                or not isinstance(name, str) or not name or name in bridges):
            return False
        target = link.get("target")
        if not isinstance(target, str) or not target:
            return False
        virtual_target = link.get("virtual_target")
        if network in expected:
            if "virtual_target" in link:
                return False
            try:
                if _xl_selector(target) != expected[network].value:
                    return False
            except ValueError:
                return False
        else:
            if "virtual_target" in link and not isinstance(virtual_target, str):
                return False
            if (network, target, virtual_target) not in plan.other_targets:
                return False
        names[network] = name
        bridges.add(name)
    if expected.keys() | {network for network, _, _ in plan.other_targets} != names.keys():
        return False

    seen: set[str] = set()
    for child in report["participants"]:
        if not isinstance(child, dict) or "for_network" not in child:
            return False
        network, name = child["for_network"], child.get("name")
        if not isinstance(name, str) or not name:
            return False
        if network is None:
            if name in bridges:
                return False
            continue
        if not isinstance(network, str) or names.get(network) != name or network in seen:
            return False
        seen.add(network)
        if network not in expected:
            continue
        # Run format 3 omits reap_unconfirmed only after tree/output cleanup. left_processes
        # records descendants found *before* cleanup, not whether they survived it.
        if (child.get("enabled") is not True or child.get("manual") is not False
                or child.get("ended") not in ("exited", "stopped", "killed", "not_started")
                or type(child.get("left_processes")) is not bool or "reap_unconfirmed" in child):
            return False
    return names.keys() == seen
