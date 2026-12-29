"""Administrator-selected standalone diagnostics for one GUI server."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import secrets
from typing import Callable

from . import process
from .config_service import ConfigService, ConfigVersion, _canonical_inputs_path
from .direct_xl import DirectXlOwner, DirectXlRow
from .paths import PathRejected
from .refusal import Refused
from .xl_channels import DirectXlSelection
from .xl_launch import XlPair, _executable_version, resolve_xl_pair


@dataclass(frozen=True)
class Registration:
    file: str
    sil: Path
    direct: Path
    bridge: Path


@dataclass(frozen=True)
class Candidate:
    registration: Registration
    definition: ConfigVersion
    version: str

    @property
    def cwd(self) -> Path:
        return self.definition.resolved_path.parent


@dataclass(frozen=True)
class Prepared:
    candidate: Candidate
    pair: XlPair
    choices: dict[str, DirectXlSelection]


def stale() -> Refused:
    return Refused(409, "selection-stale", "refresh the direct diagnostic and select again", {"mutated": False})


class DirectCatalog:
    def __init__(self, configs: ConfigService, owner: DirectXlOwner, rows: tuple[Registration, ...],
                 check_open: Callable[[], None]):
        self.configs, self.owner, self.check_open = configs, owner, check_open
        self.rows = {secrets.token_hex(16): row for row in rows}
        self.prepared: OrderedDict[str, Prepared] = OrderedDict()

    def _snapshot(self, row: Registration) -> Candidate:
        definition = self.configs._read_version_sync(row.file)
        if not definition:
            raise stale()
        try:
            # Compare actual file identities. Two root-relative names can refer to
            # the same definition, including through an in-root symbolic link.
            matches = 0
            for entry in self.rows.values():
                if entry.sil.samefile(row.sil) and not entry.direct.samefile(row.direct):
                    raise stale()
                try:
                    other = self.configs.root.resolve(entry.file).absolute
                except PathRejected:
                    continue
                if other.samefile(definition.resolved_path):
                    matches += 1
            if matches != 1:
                raise stale()
            cwd = definition.resolved_path.parent.stat()
            if not cwd.st_ino:
                raise stale()
            tools = _executable_version(self.configs.launcher.path, row.sil, row.direct, row.bridge)
        except (OSError, RuntimeError, Refused):
            raise stale() from None
        basis = (definition, cwd.st_dev, cwd.st_ino, tools)
        return Candidate(row, definition, hashlib.sha256(ascii(basis).encode()).hexdigest())

    async def candidates(self) -> list[dict]:
        def collect() -> list[dict]:
            items = []
            for key, row in self.rows.items():
                try:
                    candidate = self._snapshot(row)
                except Refused:
                    continue
                items.append(dict(id=key, label=row.file, version=candidate.version))
            return items

        return await asyncio.to_thread(collect)

    def _check(self, candidate: Candidate) -> None:
        self.check_open()
        if self._snapshot(candidate.registration) != candidate:
            raise stale()

    async def _describe(self, candidate: Candidate) -> XlPair:
        row, definition = candidate.registration, candidate.definition

        def digest() -> str:
            with row.sil.open("rb") as stream:
                return hashlib.file_digest(stream, "sha256").hexdigest()

        try:
            sil_hash = await asyncio.to_thread(digest)
            self._check(candidate)
            command = [*self.configs.launcher.prefix, "--describe-direct-xl-v1",
                       _canonical_inputs_path(definition.resolved_path), definition.sha256,
                       str(row.sil), sil_hash, str(candidate.cwd)]
            code, stdout, _ = await process.run_to_end(command, cwd=candidate.cwd, timeout_s=15,
                                                      max_output=65536, track=self.configs.checks)
            self._check(candidate)
            answer = json.loads(stdout) if not code else None
            if (not isinstance(answer, dict) or type(answer.get("direct_xl")) is not int
                    or answer["direct_xl"] != 1 or answer.get("feature") != "vector-xl-direct"
                    or not isinstance(answer.get("peer"), str) or not answer["peer"]):
                raise stale()
        except TimeoutError:
            raise Refused(504, "check-timeout", "direct diagnostic discovery timed out") from None
        except (OSError, ValueError, RecursionError):
            raise stale() from None
        peer = DirectXlRow(answer["peer"], _canonical_inputs_path(definition.resolved_path), definition.sha256)
        return resolve_xl_pair(peer, sil=row.sil, features=[answer["feature"]],
                               pairs=[(row.sil, row.direct)], bridge=row.bridge)

    async def prepare(self, key: str, version: str) -> dict:
        row = self.rows.get(key)
        if row is None:
            raise stale()
        candidate = await asyncio.to_thread(self._snapshot, row)
        if candidate.version != version:
            raise stale()
        self._check(candidate)
        pair = await self._describe(candidate)
        token = secrets.token_hex(16)
        channels = await pair.list_channels(selection_basis=token, timeout_s=5)
        self._check(candidate)
        choices = {secrets.token_hex(16): selection for selection in channels}
        self.prepared[token] = Prepared(candidate, pair, choices)
        if len(self.prepared) > 128:
            self.prepared.popitem(last=False)
        return dict(version=token, peer=pair.row.peer, channels=[
            dict(id=k, label=v.value, hw_type=v.hw_type, hw_index=v.hw_index, serial=v.serial,
                 hw_channel=v.hw_channel, shared=v.in_use_count > 0,
                 busy=not self.owner.can_reserve_channels([v.channel_key]))
            for k, v in choices.items()
        ])

    async def start(self, version: str, channel: str) -> dict:
        prepared = self.prepared.pop(version, None)
        if prepared is None or channel not in prepared.choices:
            raise stale()
        choice = prepared.choices[channel]
        candidate = prepared.candidate
        self._check(candidate)

        async def recheck() -> None:
            pair = await self._describe(candidate)
            if pair != prepared.pair:
                raise stale()
            channels = await pair.list_channels(selection_basis=version, timeout_s=5)
            self._check(candidate)
            if choice not in channels:
                raise stale()
            # A local file may have shadowed a bare command on PATH while the
            # bridge was enumerating. Use the launcher's resolver one last time.
            definition = candidate.definition
            command = [*self.configs.launcher.prefix, "--verify-direct-xl-v1",
                       _canonical_inputs_path(definition.resolved_path), definition.sha256,
                       str(pair.sil), str(candidate.cwd)]
            code, stdout, _ = await process.run_to_end(command, cwd=candidate.cwd, timeout_s=5,
                                                      max_output=128, track=self.configs.checks)
            self._check(candidate)
            if code or stdout.strip() != b"verified":
                raise stale()

        try:
            accepted = self.owner.start(prepared.pair.row, prepared.pair.direct, choice,
                                        cwd=candidate.cwd, recheck=recheck)
        except Refused as exc:
            if exc.code in ("channel-in-use", "row-already-active", "stopping-all"):
                raise Refused(409, "channel-in-use", "the direct diagnostic or channel is busy",
                              {"mutated": False}) from None
            raise
        if not await accepted.wait_ready():
            snapshot = accepted.snapshot()
            if snapshot.terminal_reason == "never-spawned":
                raise stale()
            raise Refused(502, "launcher-start", "direct diagnostic did not become ready",
                          {"target": accepted.target, "mutated": True})
        return dict(instance=self.owner.instance, target=accepted.target)
