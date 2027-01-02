#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""vehicle_sil_ethernet_bridge on real Linux interfaces, without root: a TAP device and a veth pair
made in a network namespace of a user namespace (as tests/multi_host/two_hosts.py makes its two
computers), with a SIL Kit registry and a SIL Kit peer (eth_bridge_it_peer --mode answer) inside.
The "device outside" is this script, with packet sockets of its own.

  bridge_netns.py --scenario <tap|packet|pcap|launch|launch_tap|launch_host|launch_dual> --bridge <vehicle_sil_ethernet_bridge>
                  --peer <eth_bridge_it_peer> --registry <sil-kit-registry>
                  [--launch <vehicle_sil_launch> --ecu <eth_bridge_it_ecu>]   (launch*)

tap     the bridge on a TAP device made before it starts: frames from a packet socket on the
        device reach the SIL Kit peer unchanged and its answers come back; a frame of another
        EtherType is filtered; every frame that comes in counts in ext_from_devices (the other
        end is this computer's stack); what the bridge writes to the device does not come back to it
        (loop_suspected stays 0). A second bridge on the same device is refused (busy).
        --tap-create: the device is made down (the bridge warns that it is down and reports link=up
        once brought up), forwards frames, and is gone when the bridge stops. The messages for a
        device that is missing, not a TAP, there already, and (with the capabilities dropped) not
        allowed to be made. The device removed while the bridge runs: the bridge fails with exit
        code 1.
packet  the bridge on one end of a veth pair, this script on the other: frames with no VLAN tag,
        one tag and two tags pass both ways with their tags; a frame another socket sends on the
        bridge's own interface reaches the SIL Kit peer, and does not count as from a device
        (ext_from_devices: the kernel marks it as sent here), nor do frames from the addresses of
        va and vb; what the bridge sends does not come back to it. --promiscuous sets the interface's promiscuity while the bridge
        runs only. The
        messages for an interface that is missing, not Ethernet, and (with the capability
        dropped) not allowed to be opened. The link down and up: the monitor lines and the link lines. UDP that the
        OS's own stack sends (from the other end of the veth pair, and on the bridge's own
        interface) has no checksum yet: the bridge passes it, counts it (ext_checksum_incomplete)
        and warns once where to turn the offload off; with the offload off as the warning says,
        neither. The interface removed: exit code 1.
pcap    the same veth pair with --backend pcap, which loads the libpcap of this computer: frames
        with no VLAN tag, one tag and two tags pass both ways with their tags; a frame another
        socket sends on the bridge's own interface reaches the SIL Kit peer, and counts as from a
        device unless it is from the address of an interface (libpcap lists them); what the bridge sends
        does not come back to it. --promiscuous, --list-targets. The messages for an interface
        that is missing, not Ethernet, down, and (with the capability dropped) not allowed to be
        opened. The link down and up: the monitor lines and the link lines. A bridge with --backend
        packet on the same interface: each finds the other's mark (the link lines' shared and
        peers, a warning), and --list-targets says the interface is in use; once it stops, the
        first one's shared is 0 again. The interface removed: exit code 1.
launch  vehicle_sil_launch run --connect ETH_EXT=va starts the bridge itself (found on PATH, with
        --backend packet, the default on Linux) on one end of a veth pair; this script answers at
        the other end. launch_tap: the same with --connect ETH_EXT=tap:vsil0 on a TAP device (the
        bridge gets --backend tap), where this script is a socket on the device. A scenario (--speed 1 --strict) expects 3 answers at the ECU eth_bridge_it_ecu; the
        run passes without a finding, the bridge was given the ECU's MAC address as --src-mac, and
        the launcher stopped it with exit code 0 at the end. The result and the events "outside"
        count at least 3 frames each way, as the bridge's last statistics line in its log does.
Every scenario but launch*: real Linux interfaces and refusal paths.

Exit code 77 (skipped), with the reason, where this cannot be made:
 - no user namespaces (not Linux; no unshare or ip; unprivileged user namespaces turned off): as
   two_hosts.py, a failure instead with VEHICLE_SIL_REQUIRE_MULTI_HOST=1;
 - the namespace is there, but a TAP device, a veth pair or a packet socket cannot be made in it:
 a failure instead with VEHICLE_SIL_REQUIRE_ETHERNET_NETNS=1;
 - pcap: libpcap is not installed (the bridge says so): a failure instead with
   VEHICLE_SIL_REQUIRE_ETHERNET_NETNS=1.
Any failure after that fails the test. A part that needs a tool that is not installed (setpriv,
ethtool) is left out and said so ("NOT CHECKED"); with VEHICLE_SIL_REQUIRE_ETHERNET_NETNS=1 that
fails the test too.

EtherType 0x88B5 is known to be free for local experiments (not checked against the standard).
"""
import argparse
import json
import os
import pathlib
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time

_COMMON_DIR = str(pathlib.Path(__file__).resolve().parents[1] / "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from timeout_scale import timeout_scale  # noqa: E402

SKIP = 77
REGISTRY_PORT = 18500
REGISTRY_URI = f"silkit://127.0.0.1:{REGISTRY_PORT}"
NETWORK = "ETH_NETNS"

PEER_MAC = bytes.fromhex("020000000001")  # the SIL Kit side (launch: the ECU eth_bridge_it_ecu)
DEVICE_MAC = bytes.fromhex("020000000002")  # this script, outside
OTHER_MAC = bytes.fromhex("020000000003")  # another program on the bridge's own interface
BROADCAST = b"\xff" * 6
EXPERIMENTAL = 0x88B5
OTHER_ETHERTYPE = 0x88B6

# linux/if_packet.h
ETH_P_ALL = 0x0003
SOL_PACKET = 263
PACKET_AUXDATA = 8
PACKET_OUTGOING = 4
TP_STATUS_VLAN_VALID = 1 << 4
TP_STATUS_VLAN_TPID_VALID = 1 << 6

try:
    SCALE = timeout_scale()
except ValueError as e:
    raise SystemExit(str(e)) from None
WAIT = 30 * SCALE

STATISTICS = ("silkit_to_ext", "ext_to_silkit", "ext_from_devices", "own_tx_dropped", "loop_suspected", "mac_unguarded",
              "filtered_to_ext", "filtered_from_ext", "oversize", "malformed", "ext_overruns", "ext_queue_full",
              "ext_tx_failures", "silkit_tx_failures", "ext_checksum_incomplete")


def say(text: str) -> None:
    print(f"bridge_netns: {text}", flush=True)


def fail(why: str) -> None:
    say(f"FAILED: {why}")
    sys.exit(1)


def skip_no_namespace(why: str) -> None:
    if os.environ.get("VEHICLE_SIL_REQUIRE_MULTI_HOST") == "1":
        fail(f"the namespace cannot be made, and VEHICLE_SIL_REQUIRE_MULTI_HOST=1 asks for it: {why}")
    say(f"skipped: no user namespace with a network of its own: {why}")
    sys.exit(SKIP)


def skip_no_interface(why: str) -> None:
    if os.environ.get("VEHICLE_SIL_REQUIRE_ETHERNET_NETNS") == "1":
        fail(f"the interfaces cannot be made, and VEHICLE_SIL_REQUIRE_ETHERNET_NETNS=1 asks for them: {why}")
    say(f"skipped: the user namespace is there, but the interfaces of the test cannot be made in it: {why}")
    sys.exit(SKIP)


def skip_no_libpcap(why: str) -> None:
    if os.environ.get("VEHICLE_SIL_REQUIRE_ETHERNET_NETNS") == "1":
        fail(f"libpcap is not installed, and VEHICLE_SIL_REQUIRE_ETHERNET_NETNS=1 asks for it (Debian and Ubuntu: the package "
             f"libpcap0.8; Fedora: libpcap): {why}")
    say(f"skipped: libpcap is not installed on this computer: {why}")
    sys.exit(SKIP)


TOOL_PACKAGES = {"setpriv": "util-linux"}


def not_checked(scenario: str, tool: str, what: str) -> None:
    """A part of the test that needs `tool`, which is not installed here."""
    if os.environ.get("VEHICLE_SIL_REQUIRE_ETHERNET_NETNS") == "1":
        fail(f"{scenario}: {tool} is not installed, and VEHICLE_SIL_REQUIRE_ETHERNET_NETNS=1 asks for every part of the test; "
             f"not checked without it: {what}. Install {tool} (the package {TOOL_PACKAGES.get(tool, tool)}).")
    say(f"{scenario}: NOT CHECKED (no {tool}): {what}")


def check(condition: bool, what: str) -> None:
    if not condition:
        fail(what)


def outer(args: argparse.Namespace) -> None:
    if not sys.platform.startswith("linux"):
        skip_no_namespace("this is " + sys.platform)
    for tool in ("unshare", "ip", "mount"):
        if shutil.which(tool) is None:
            skip_no_namespace(f"{tool} is not installed (util-linux and iproute2)")
    probe = subprocess.run(["unshare", "-Urnm", "true"], capture_output=True, text=True)
    if probe.returncode != 0:
        skip_no_namespace("unshare -Urnm fails, so unprivileged user namespaces are turned off here (for example "
                          "kernel.apparmor_restrict_unprivileged_userns=1): " + (probe.stderr.strip() or f"exit {probe.returncode}"))
    run = subprocess.run(["unshare", "-Urnm", "--propagation", "private", sys.executable, os.path.abspath(__file__), "--inner",
                          "--scenario", args.scenario, "--bridge", args.bridge, "--peer", args.peer, "--registry", args.registry,
                          *(["--launch", args.launch, "--ecu", args.ecu] if args.scenario.startswith("launch") else [])],
                         timeout=600 * SCALE)
    sys.exit(run.returncode)


class Proc:
    """A program in the namespace, its output read line by line."""

    def __init__(self, argv: list[str], cwd: str, env: dict[str, str] | None = None, stdin_line: str | None = None):
        self.lines: list[str] = []
        self.lock = threading.Condition()
        self.p = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.PIPE if stdin_line is not None else subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  text=True, start_new_session=True, env=env)
        if stdin_line is not None and self.p.stdin is not None:
            self.p.stdin.write(stdin_line + "\n")
            self.p.stdin.flush()
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self) -> None:
        try:
            for line in self.p.stdout:
                with self.lock:
                    self.lines.append(line.rstrip("\n"))
                    self.lock.notify_all()
        finally:
            with self.lock:
                self.lock.notify_all()

    def text(self) -> str:
        with self.lock:
            return "\n".join(self.lines)

    def wait_until(self, predicate, describe, timeout: float = WAIT) -> None:
        """Waits until `predicate(lines)` holds, woken on every output line; fails after `timeout` s or on EOF."""
        end = time.monotonic() + timeout
        with self.lock:
            while True:
                if predicate(self.lines):
                    return
                remaining = end - time.monotonic()
                if remaining <= 0 or (self.p.poll() is not None and not self.reader.is_alive()):
                    fail(f"{describe(self.lines)}; the output:\n{chr(10).join(self.lines)}")
                self.lock.wait(min(0.2, remaining))

    def wait_for(self, part: str, timeout: float = WAIT) -> str:
        """The first line with `part`; fails after `timeout` s or when the program has ended without it."""
        end = time.monotonic() + timeout
        with self.lock:
            while True:
                for line in self.lines:
                    if part in line:
                        return line
                remaining = end - time.monotonic()
                if remaining <= 0 or (self.p.poll() is not None and not self.reader.is_alive()):
                    fail(f"no line with {part!r} within {timeout} s; the output:\n{chr(10).join(self.lines)}")
                self.lock.wait(min(0.2, remaining))

    @staticmethod
    def _link_values(lines: list[str]) -> list[str]:
        values = [line.split("link link=", 1)[1].split()[0] for line in lines if line.startswith("[eth-bridge] link link=")]
        values = [value for i, value in enumerate(values) if i == 0 or value != values[i - 1]]
        return values[1:] if values[:1] == ["unknown"] else values

    def link_values(self) -> list[str]:
        """The values of the `link link=<value> ...` lines so far, in order (the keys after the value
        left out, and with them the lines that differ only there); a first `unknown` (printed before
        the link's first report arrived) is left out."""
        with self.lock:
            return self._link_values(self.lines)

    def wait_for_link_values(self, expected: list[str], timeout: float = WAIT) -> None:
        """Waits until the `link link=<value>` lines are exactly `expected` (a line is printed only when the value
        changes, so two equal values never follow each other)."""
        self.wait_until(
            lambda lines: self._link_values(lines) == expected,
            lambda lines: f"the link lines are {self._link_values(lines)}, not {expected}",
            timeout=timeout,
        )

    def wait(self, timeout: float = WAIT) -> int:
        try:
            code = self.p.wait(timeout)
        except subprocess.TimeoutExpired:
            fail(f"still running after {timeout} s; the output:\n{self.text()}")
        self.reader.join(10)
        return code

    def stop(self) -> int:
        """SIGTERM, as a user's stop; the exit code."""
        self.p.send_signal(signal.SIGTERM)
        return self.wait()

    def end(self) -> None:
        if self.p.poll() is None:
            os.killpg(self.p.pid, signal.SIGKILL)
            self.p.wait(10)


def make(*argv: str) -> None:
    """A step that makes the interfaces: where it fails, the test cannot run here (skip)."""
    r = subprocess.run(argv, capture_output=True, text=True)
    if r.returncode != 0:
        skip_no_interface(f"{' '.join(argv)}: {r.stderr.strip() or f'exit {r.returncode}'}")


def sh(*argv: str) -> str:
    """A step of the test once the interfaces are made: where it fails, the test fails."""
    r = subprocess.run(argv, capture_output=True, text=True)
    if r.returncode != 0:
        fail(f"{' '.join(argv)}: {r.stderr.strip() or f'exit {r.returncode}'}")
    return r.stdout


def frame(destination: bytes, source: bytes, ether_type: int, payload_bytes: int, first: int, tags: bytes = b"") -> bytes:
    payload = bytes((first + i) & 0xFF for i in range(payload_bytes))
    return destination + source + tags + struct.pack("!H", ether_type) + payload


def tag(tpid: int, tci: int) -> bytes:
    return struct.pack("!HH", tpid, tci)


def answer_to(request: bytes) -> bytes:
    """What the SIL Kit peer sends back: to the source, from its own address, the rest unchanged."""
    return request[6:12] + PEER_MAC + request[12:]


class Wire:
    """A packet socket on one interface: a device (or another program) there."""

    def __init__(self, interface: str):
        try:
            self.s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
        except OSError as e:
            skip_no_interface(f"a packet socket: {e}")
        self.s.bind((interface, 0))
        self.s.setsockopt(SOL_PACKET, PACKET_AUXDATA, 1)
        self.seen: list[tuple[bytes, int]] = []  # every frame of the test's EtherTypes: (bytes, packet type)

    def send(self, data: bytes) -> None:
        self.s.send(data)

    def _receive(self, timeout: float) -> tuple[bytes, int] | None:
        self.s.settimeout(timeout)
        try:
            data, ancillary, _, address = self.s.recvmsg(65536, socket.CMSG_SPACE(20))
        except (socket.timeout, TimeoutError):
            return None
        # The kernel takes the outer VLAN tag out of a received frame and tells it beside the frame.
        for level, kind, value in ancillary:
            if level == SOL_PACKET and kind == PACKET_AUXDATA and len(value) >= 20:
                status, _, _, _, _, tci, tpid = struct.unpack("IIIHHHH", value[:20])
                if tci or status & TP_STATUS_VLAN_VALID:
                    data = data[:12] + tag(tpid if status & TP_STATUS_VLAN_TPID_VALID else 0x8100, tci) + data[12:]
        return data, address[2]

    def expect(self, wanted: bytes, what: str, outgoing: bool = False) -> None:
        """Waits for the frame `wanted` (as received, or as sent by another socket on this interface)."""
        end = time.monotonic() + WAIT
        while time.monotonic() < end:
            got = self._receive(0.5)
            if got is None:
                continue
            data, kind = got
            if EXPERIMENTAL.to_bytes(2, "big") not in data[12:22] and OTHER_ETHERTYPE.to_bytes(2, "big") not in data[12:22]:
                continue  # the kernel's own frames (IPv6 neighbour discovery)
            self.seen.append((data, kind))
            if data == wanted and (kind == PACKET_OUTGOING) == outgoing:
                return
        fail(f"{what}: the frame {wanted.hex()} did not arrive; the frames of the test seen here: "
             + ", ".join(f"{d.hex()} (packet type {k})" for d, k in self.seen))


def statistics(text: str) -> dict[str, int]:
    lines = [line for line in text.splitlines() if "] stats " in line]
    check(len(lines) == 1, f"the bridge prints one statistics line:\n{text}")
    found = dict((k, int(v)) for k, v in re.findall(r"\b([a-z_]+)=([0-9]+)", lines[0]))
    check(tuple(found) == STATISTICS, f"the statistics line has the documented keys in order: {lines[0]}")
    return found


def interface_address(name: str) -> bytes:
    found = re.search(r"link/ether ([0-9a-f:]{17})", sh("ip", "-o", "link", "show", name))
    check(found is not None, f"ip link shows the MAC address of {name}")
    return bytes.fromhex(found.group(1).replace(":", ""))


def check_counted_from_devices(stats: dict[str, int], from_devices: int, own: int, what: str) -> None:
    """ext_from_devices has the `from_devices` frames of the test (the OS's own frames may add to
    them), and not the `own` ones this computer sent (from the address of va or of vb: the
    namespace is this computer; with packet also those the kernel marks as sent on va): of all the
    frames that came in, those `own` frames are not among the counted ones."""
    came_in = stats["ext_to_silkit"] + stats["filtered_from_ext"]
    check(from_devices <= stats["ext_from_devices"] <= came_in - own,
          f"ext_from_devices counts the {from_devices} frames from devices and not the {own} this computer sent "
          f"(at most {came_in} came in): {stats}")
    say(f"{what}: ext_from_devices counted the frames from devices, not those this computer sent")


class World:
    """The registry, the SIL Kit peer, and the bridges of one scenario."""

    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.work = tempfile.mkdtemp(prefix="bridge_netns-")
        self.procs: list[Proc] = []
        self.bridge_path = os.path.realpath(args.bridge)
        registry = self.run([args.registry, "--listen-uri", REGISTRY_URI])
        end = time.monotonic() + WAIT
        while True:
            try:
                socket.create_connection(("127.0.0.1", REGISTRY_PORT), 0.5).close()
                break
            except OSError:
                if time.monotonic() > end or registry.p.poll() is not None:
                    fail("the registry does not listen:\n" + registry.text())
                time.sleep(0.05)
        self.peer: Proc | None = None

    def run(self, argv: list[str], env: dict[str, str] | None = None, stdin_line: str | None = None) -> Proc:
        p = Proc(argv, self.work, env, stdin_line=stdin_line)
        self.procs.append(p)
        return p

    def bridge_argv(self, backend: str, interface: str, more: list[str], participant: str,
                    registry_uri: str = REGISTRY_URI) -> list[str]:
        return [self.bridge_path, "--registry-uri", registry_uri, "--name", participant, "--network", NETWORK,
                "--backend", backend, "--interface", interface, *more]

    def bridge(self, backend: str, interface: str, more: list[str], participant: str = "EthernetBridge",
               before: list[str] | None = None) -> Proc:
        return self.run((before or []) + self.bridge_argv(backend, interface, more, participant))

    def start_peer(self, bridge_participant: str) -> None:
        self.peer = self.run([self.args.peer, "--registry-uri", REGISTRY_URI, "--network", NETWORK, "--bridge", bridge_participant,
                              "--mode", "answer", "--mac", "02:00:00:00:00:01", "--timeout-ms", str(int(WAIT * 1000))])
        self.peer.wait_for("[peer] ready")

    def refused(self, backend: str, interface: str, more: list[str], message: str, participant: str,
                before: list[str] | None = None) -> None:
        """The bridge ends with exit code 3 and exactly `message` as the reason."""
        b = self.bridge(backend, interface, more, participant, before)
        code = b.wait()
        line = f"[eth-bridge] FAIL setup: {message}"
        check(code == 3 and line in b.text().splitlines(), f"the bridge is refused (exit code 3) with\n  {line}\nbut ended with "
                                                           f"{code} and:\n{b.text()}")

    def end(self) -> None:
        for p in self.procs:
            p.end()
        shutil.rmtree(self.work, ignore_errors=True)


def round_trips(world: World, wire: Wire, requests: list[bytes], what: str) -> None:
    """Each request sent on `wire` reaches the SIL Kit peer unchanged, and its answer comes back."""
    for request in requests:
        wire.send(request)
        wire.expect(answer_to(request), what)
        world.peer.wait_for(f"[peer] rx {request.hex()}")
    # Our own frames do not come back to the socket that sent them.
    own = [d.hex() for d, _ in wire.seen if d in requests]
    check(not own, f"{what}: the packet socket got frames it sent itself: {own}")


def no_capability(*names: str) -> list[str] | None:
    """A prefix that runs a program without the capabilities `names`, or None without setpriv."""
    if shutil.which("setpriv") is None:
        return None
    return ["setpriv", "--bounding-set", ",".join("-" + n for n in names), "--inh-caps", "-all"]


def interfaces_here() -> str:
    return ", ".join(name for _, name in socket.if_nameindex())


def tap(world: World) -> None:
    make("ip", "tuntap", "add", "dev", "vsil0", "mode", "tap")
    make("ip", "link", "set", "vsil0", "up")
    wire = Wire("vsil0")

    bridge = world.bridge("tap", "vsil0", ["--ethertype", "0x88b5"])
    started = bridge.wait_for("Ctrl+C to stop")
    check(f"(participant 'EthernetBridge', {REGISTRY_URI}) <-> tap 'vsil0' (TAP device in this computer): EtherType 0x88b5 only, "
          "both ways; MAC guard on; Ctrl+C to stop" in started, "the start line names the TAP device:\n" + started)
    # The device is up and the bridge has just attached to it: the first link line says up, not down
    # for the moment the kernel needs to show the carrier in the interface flags.
    bridge.wait_for_link_values(["up"], 5)
    world.start_peer("EthernetBridge")

    requests = [frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 1), frame(BROADCAST, DEVICE_MAC, EXPERIMENTAL, 100, 2),
                frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 1500, 3)]
    round_trips(world, wire, requests, "tap")
    wire.send(frame(PEER_MAC, DEVICE_MAC, OTHER_ETHERTYPE, 46, 4))  # not let in
    # One more round trip behind it, so that the bridge has seen the frame above when it stops.
    last = frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 5)
    round_trips(world, wire, [last], "tap")
    requests.append(last)
    say("tap: frames from the device reached the SIL Kit peer and its answers came back")

    # A TAP device serves one program.
    world.refused("tap", "vsil0", [], "cannot attach to TAP 'vsil0': Device or resource busy. Another program has it open, and a "
                  "TAP device serves one program: stop that program, or use another TAP device.", "SecondBridge")

    check(bridge.stop() == 0, "the bridge stops with exit code 0:\n" + bridge.text())
    stats = statistics(bridge.text())
    check(stats["ext_to_silkit"] == len(requests) and stats["silkit_to_ext"] == len(requests),
          f"the bridge forwarded {len(requests)} frames each way: {stats}")
    check(stats["filtered_from_ext"] >= 1, f"the frame of another EtherType was filtered: {stats}")
    # The other end of a TAP device is this computer's network stack: whatever comes in is from the
    # far side, also the frames from the device's own address.
    check(stats["ext_from_devices"] == stats["ext_to_silkit"] + stats["filtered_from_ext"],
          f"on a TAP device every frame that came in counts in ext_from_devices: {stats}")
    # The answers the bridge wrote to the device have the SIL Kit peer's source address: had one
    # come back to the bridge, it would have counted it (the link says it does not echo).
    check(stats["loop_suspected"] == 0 and stats["own_tx_dropped"] == 0 and "warning:" not in bridge.text(),
          f"nothing the bridge wrote to the TAP device came back to it:\n{bridge.text()}")
    say("tap: what the bridge wrote did not come back to it (loop_suspected=0, own_tx_dropped=0, no warning)")

    # --tap-create: made down, gone with the bridge.
    made = world.bridge("tap", "vsil1", ["--tap-create", "--ethertype", "0x88b5"], "CreatingBridge")
    made.wait_for("<-> tap 'vsil1' (TAP device in this computer, made by the bridge)")
    made.wait_for("[eth-bridge] warning: interface 'vsil1' is down: no frame passes until it is up. Bring it up with 'sudo ip "
                  "link set vsil1 up'.")
    sh("ip", "link", "set", "vsil1", "up")
    # Raising vsil1 immediately after the startup warning may transition Unknown -> Up (which omits
    # the health line as the first report of a healthy link) or Down -> Up; wait for the
    # machine-facing link=up state here. Deterministic Down -> Up health-line recovery is covered by
    # the packet and pcap scenarios and test_bridge_format.cpp.
    made.wait_until(
        lambda lines: Proc._link_values(lines) in (["up"], ["down", "up"]),
        lambda lines: f"the link lines are {Proc._link_values(lines)}, not ['up'] or ['down', 'up']",
    )
    wire1 = Wire("vsil1")
    round_trips(world, wire1, [frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 6)], "tap made by the bridge")
    check(made.stop() == 0, "the bridge that made its TAP device stops with exit code 0:\n" + made.text())
    check(subprocess.run(["ip", "link", "show", "vsil1"], capture_output=True).returncode != 0,
          "the TAP device the bridge made is gone when the bridge has stopped")
    say("tap: --tap-create made the device, warned that it was down, reached link=up, forwarded frames, and removed it")

    # What is refused, and how the message tells to fix it.
    world.refused("tap", "nope0", [],
                  "no TAP device 'nope0'. Make it first: 'sudo ip tuntap add dev nope0 mode tap user $USER' and 'sudo ip link set "
                  "nope0 up'; or let the bridge make it while it runs with --tap-create (needs CAP_NET_ADMIN). Interfaces here: "
                  f"{interfaces_here()}.", "Refused1")
    world.refused("tap", "lo", [], "interface 'lo' is not a TAP device. For a network interface use --backend packet; a TAP device "
                  "is made with 'sudo ip tuntap add dev <name> mode tap user $USER'.", "Refused2")
    world.refused("tap", "vsil0", ["--tap-create"], "cannot create TAP 'vsil0': an interface with that name exists. Leave out "
                  "--tap-create to attach to it, or choose another name.", "Refused3")
    world.refused("tap", "an-interface-name-too-long", [],
                  "interface name 'an-interface-name-too-long' cannot be used: Linux interface names have 1 to 15 characters. "
                  "Give the name as --list-targets prints it.", "Refused4")
    without = no_capability("net_admin")
    if without is None:
        not_checked("tap", "setpriv", "the message when the TAP device may not be made")
    else:
        world.refused("tap", "vsil2", ["--tap-create"],
                      "cannot create TAP 'vsil2': Operation not permitted. Creating a TAP device needs CAP_NET_ADMIN: make it "
                      "first with 'sudo ip tuntap add dev vsil2 mode tap user $USER' and 'sudo ip link set vsil2 up' and leave "
                      "out --tap-create, or run as root.", "Refused5", before=without)
    say("tap: the messages for a device that is missing, not a TAP, there already, badly named, not allowed")

    # The device removed while the bridge runs.
    last_bridge = world.bridge("tap", "vsil0", [], "LastBridge")
    last_bridge.wait_for("Ctrl+C to stop")
    sh("ip", "link", "del", "vsil0")
    code = last_bridge.wait()
    check(code == 1 and "[eth-bridge] FAIL: interface 'vsil0' is gone (removed or renamed while the bridge ran)" in last_bridge.text()
          and "] stats silkit_to_ext=" in last_bridge.text(),
          f"the bridge fails (exit code 1, not {code}) when its TAP device is removed, with its statistics:\n{last_bridge.text()}")
    say("tap: the device removed while the bridge ran: FAIL and exit code 1")


def packet(world: World) -> None:
    make("ip", "link", "add", "va", "type", "veth", "peer", "name", "vb")
    make("ip", "link", "set", "va", "up")
    make("ip", "link", "set", "vb", "up")
    far = Wire("vb")  # the device at the other end of the cable
    near = Wire("va")  # another program on the bridge's own interface

    check("promiscuity 0" in sh("ip", "-d", "link", "show", "va"), "va is not promiscuous before the bridge starts")
    bridge = world.bridge("packet", "va", ["--ethertype", "0x88b5", "--promiscuous"])
    started = bridge.wait_for("Ctrl+C to stop")
    check(f"(participant 'EthernetBridge', {REGISTRY_URI}) <-> packet 'va' (network interface): EtherType 0x88b5 only, both ways; "
          "promiscuous on; MAC guard on; Ctrl+C to stop" in started, "the start line names the interface:\n" + started)
    check("promiscuity 1" in sh("ip", "-d", "link", "show", "va"), "--promiscuous makes va promiscuous while the bridge runs")
    world.start_peer("EthernetBridge")

    one_tag = tag(0x8100, 0x6005)  # priority 3, VLAN 5
    requests = [frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 1),
                frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 2, one_tag),
                frame(BROADCAST, DEVICE_MAC, EXPERIMENTAL, 60, 3, tag(0x8100, 0x0001)),
                frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 4, tag(0x88A8, 0x0064) + tag(0x8100, 0x0005)),
                frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 1500, 5),
                frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 1500, 6, one_tag)]
    round_trips(world, far, requests, "packet")
    say("packet: frames with no tag, one VLAN tag and two tags passed both ways with their tags")

    # Another program on this computer sends on the bridge's own interface: the bridge sees it,
    # and that program's socket sees the bridge's answer go out.
    local = frame(PEER_MAC, OTHER_MAC, EXPERIMENTAL, 46, 7, one_tag)
    near.send(local)
    world.peer.wait_for(f"[peer] rx {local.hex()}")
    near.expect(answer_to(local), "another socket on the bridge's interface", outgoing=True)
    far.expect(answer_to(local), "the far end, for the frame of another socket")
    requests.append(local)
    say("packet: a frame another socket sent on the bridge's interface reached the SIL Kit peer")

    # This computer sends from the interface's own address: forwarded, but not from a device.
    own = frame(PEER_MAC, interface_address("va"), EXPERIMENTAL, 46, 11, one_tag)
    near.send(own)
    world.peer.wait_for(f"[peer] rx {own.hex()}")
    near.expect(answer_to(own), "va's own address, for the answer", outgoing=True)
    requests.append(own)
    # Also from the address of another adapter of this computer (vb: the namespace is the computer).
    other_adapter = frame(PEER_MAC, interface_address("vb"), EXPERIMENTAL, 46, 12)
    round_trips(world, far, [other_adapter], "from another adapter of this computer")
    requests.append(other_adapter)

    far.send(frame(PEER_MAC, DEVICE_MAC, OTHER_ETHERTYPE, 46, 8))  # not let in
    last = frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 9)
    round_trips(world, far, [last], "packet")
    requests.append(last)

    # The link down and up again: the monitor lines.
    bridge.wait_for_link_values(["up"])  # the first line after the start: up, once
    sh("ip", "link", "set", "vb", "down")
    bridge.wait_for("[eth-bridge] interface va: link down")
    bridge.wait_for_link_values(["up", "down"])
    sh("ip", "link", "set", "vb", "up")
    bridge.wait_for("[eth-bridge] interface va: link up")
    bridge.wait_for_link_values(["up", "down", "up"])
    say("packet: the link down and up again: the bridge said so")

    check(bridge.stop() == 0, "the bridge stops with exit code 0:\n" + bridge.text())
    stats = statistics(bridge.text())
    check(stats["ext_to_silkit"] == len(requests) and stats["silkit_to_ext"] == len(requests),
          f"the bridge forwarded {len(requests)} frames each way: {stats}")
    check(stats["filtered_from_ext"] >= 1, f"the frame of another EtherType was filtered: {stats}")
    # From devices: every request but the one sent on va by another socket (the kernel marks it as
    # sent here), the one from va's address and the one from vb's; and the frame of another EtherType.
    check_counted_from_devices(stats, len(requests) - 3 + 1, 3, "packet")
    check(stats["loop_suspected"] == 0 and stats["own_tx_dropped"] == 0 and "warning:" not in bridge.text(),
          f"nothing the bridge sent on its socket came back to it:\n{bridge.text()}")
    say("packet: what the bridge sent did not come back to it (loop_suspected=0, own_tx_dropped=0, no warning)")
    check("promiscuity 0" in sh("ip", "-d", "link", "show", "va"), "va is not promiscuous any more once the bridge has stopped")

    os_stack_checksums(world, far)

    world.refused("packet", "nope0", ["--all-frames"],
                  f"no interface 'nope0' for --backend packet. Interfaces here: {interfaces_here()} (run --list-targets).",
                  "Refused1")
    world.refused("packet", "lo", ["--all-frames"],
                  "interface 'lo' is not Ethernet (link type 772): --backend packet carries Ethernet frames only. Choose an "
                  "Ethernet interface (run --list-targets).", "Refused2")
    without = no_capability("net_raw")
    if without is None:
        not_checked("packet", "setpriv", "the message when the packet socket may not be opened")
    else:
        world.refused("packet", "va", ["--all-frames"],
                      "cannot open a packet socket on 'va': Operation not permitted. A network interface needs CAP_NET_RAW: run "
                      f"'sudo setcap cap_net_raw+ep {world.bridge_path}' once, or run as root.", "Refused3", before=without)
    say("packet: the messages for an interface that is missing, not Ethernet, not allowed")

    last_bridge = world.bridge("packet", "va", ["--all-frames"], "LastBridge")
    last_bridge.wait_for("Ctrl+C to stop")
    sh("ip", "link", "del", "va")
    code = last_bridge.wait()
    check(code == 1 and "[eth-bridge] FAIL: interface 'va' is gone (removed or renamed while the bridge ran)" in last_bridge.text()
          and "] stats silkit_to_ext=" in last_bridge.text(),
          f"the bridge fails (exit code 1, not {code}) when its interface is removed, with its statistics:\n{last_bridge.text()}")
    say("packet: the interface removed while the bridge ran: FAIL and exit code 1")


def checksum_warning(interface: str, sent_here: bool) -> str:
    if sent_here:
        return (f"[eth-bridge] warning: interface '{interface}': a frame this computer's OS sent on it has no TCP/UDP checksum yet: "
                "the OS leaves the checksum to the network adapter (checksum offload), and the bridge sees the frame before "
                "that. The bridge passes such frames on as they are, and a receiver in SIL Kit that checks checksums drops "
                f"them. Turn the offload off with 'sudo ethtool -K {interface} tx off'; or, if the peer is this computer's OS, "
                "use --backend tap instead. This warning is given once.")
    return (f"[eth-bridge] warning: interface '{interface}': a frame received on it has no TCP/UDP checksum: this computer's OS "
            "sent it through a virtual interface (the other end of a veth pair) and left the checksum to a network adapter "
            "that is not there (checksum offload). The bridge passes such frames on as they are, and a receiver in SIL Kit "
            "that checks checksums drops them. Turn the offload off on the interface the frames are sent from (for a veth "
            f"pair the other end, not '{interface}'): 'sudo ethtool -K <that interface> tx off'; or, if the peer is this "
            "computer's OS, use --backend tap instead. This warning is given once.")


def os_stack_checksums(world: World, far: Wire) -> None:
    """UDP from the OS's own stack, from the far end of the veth pair and on the bridge's own
    interface: the kernel leaves the checksum to the network adapter, and a veth pair has none."""
    # vb was down for a moment: the kernel left that as an error on the socket bound to it, which
    # the next call on the socket would get. Take it off.
    far.s.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
    for interface, own, peer in (("vb", "10.9.0.1/24", "10.9.0.2"), ("va", "10.9.1.1/24", "10.9.1.2")):
        sh("ip", "addr", "add", own, "dev", interface)
        sh("ip", "neigh", "replace", peer, "lladdr", "02:00:00:00:00:01", "dev", interface, "nud", "permanent")
    datagrams = 3
    monitor_line = "[eth-bridge] interface va: link up; since the last report: ext_checksum_incomplete +"

    def run(participant: str, first: int, targets: list[str], wait_for_monitor_line: bool) -> tuple[Proc, dict[str, int]]:
        bridge = world.bridge("packet", "va", ["--all-frames"], participant)
        bridge.wait_for("Ctrl+C to stop")
        udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        payloads = [bytes([0xC5, first + i]) * 16 for i in range(datagrams * len(targets))]
        for i, payload in enumerate(payloads):
            udp.sendto(payload, (targets[i % len(targets)], 5555))
        udp.close()
        # The frames reach the SIL Kit peer as they are. A frame of the test behind them, so that
        # the bridge has seen them all when it stops.
        for payload in payloads:
            world.peer.wait_for(payload.hex())
        marker = frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, first)
        far.send(marker)
        world.peer.wait_for(f"[peer] rx {marker.hex()}")
        if wait_for_monitor_line:
            bridge.wait_for(monitor_line)
        check(bridge.stop() == 0, "the bridge stops with exit code 0:\n" + bridge.text())
        return bridge, statistics(bridge.text())

    for participant, first, target, sent_here in (("ChecksumBridge", 0x20, "10.9.0.2", False),
                                                  ("ChecksumOwnBridge", 0x30, "10.9.1.2", True)):
        bridge, stats = run(participant, first, [target], True)
        warnings = [line for line in bridge.text().splitlines() if "warning:" in line]
        check(warnings == [checksum_warning("va", sent_here)],
              "the bridge warns once, and only, about the checksums the OS left out, and tells where to turn the offload off "
              f"(frames sent on its own interface: {sent_here}):\n" + bridge.text())
        check(stats["ext_checksum_incomplete"] >= datagrams and stats["ext_to_silkit"] > datagrams,
              f"the bridge passed the {datagrams} UDP frames on and counted them as ext_checksum_incomplete: {stats}")
    say("packet: UDP of the OS's own stack without its checksum (from the far end, and on the bridge's interface): passed on, "
        "counted, one warning")

    # What the warnings tell to do.
    if shutil.which("ethtool") is None:
        not_checked("packet", "ethtool", "that the warning's 'ethtool -K <interface> tx off' ends the frames without a checksum")
        return
    sh("ethtool", "-K", "vb", "tx", "off")
    sh("ethtool", "-K", "va", "tx", "off")
    bridge, stats = run("ChecksumOffBridge", 0x40, ["10.9.0.2", "10.9.1.2"], False)
    check(stats["ext_checksum_incomplete"] == 0 and "warning:" not in bridge.text() and monitor_line not in bridge.text(),
          f"with 'ethtool -K <interface> tx off' no frame lacks its checksum and the bridge does not warn: {stats}\n{bridge.text()}")
    say("packet: with the offload off as the warnings say: no such frame, no warning")


def refused_like(world: World, interface: str, participant: str, pattern: str, what: str, before: list[str] | None = None) -> None:
    """The bridge with --backend pcap ends with exit code 3 and a reason that matches `pattern` as a whole
    (libpcap's own words inside it differ between its versions)."""
    b = world.bridge("pcap", interface, ["--all-frames"], participant, before)
    code = b.wait()
    lines = [line.removeprefix("[eth-bridge] FAIL setup: ") for line in b.text().splitlines()
             if line.startswith("[eth-bridge] FAIL setup: ")]
    check(code == 3 and len(lines) == 1 and re.fullmatch(pattern, lines[0]) is not None,
          f"{what}: the bridge is refused (exit code 3) with a reason like\n  {pattern}\nbut ended with {code} and:\n{b.text()}")


def pcap(world: World) -> None:
    # Is libpcap here? The bridge says so itself, before it touches anything.
    listing = world.run([world.bridge_path, "--list-targets", "--backend", "pcap"])
    code = listing.wait()
    if code == 3 and "libpcap is not installed: cannot load " in listing.text():
        skip_no_libpcap(listing.text().strip())
    make("ip", "link", "add", "va", "type", "veth", "peer", "name", "vb")
    make("ip", "link", "set", "va", "up")
    make("ip", "link", "set", "vb", "up")
    listing = world.run([world.bridge_path, "--list-targets", "--backend", "pcap"])
    code = listing.wait()
    check(code == 0 and re.search(r"^interfaces libpcap offers \(libpcap version .*\); --backend pcap takes the Ethernet ones:$",
                                  listing.text(), re.M) is not None
          and re.search(r"^  --interface va +up", listing.text(), re.M) is not None,
          f"--list-targets --backend pcap lists what libpcap offers, va among it (exit code {code}):\n{listing.text()}")
    say("pcap: " + listing.text().splitlines()[0])
    far = Wire("vb")  # the device at the other end of the cable
    near = Wire("va")  # another program on the bridge's own interface

    check("promiscuity 0" in sh("ip", "-d", "link", "show", "va"), "va is not promiscuous before the bridge starts")
    bridge = world.bridge("pcap", "va", ["--ethertype", "0x88b5", "--promiscuous"])
    started = bridge.wait_for("Ctrl+C to stop")
    check(f"(participant 'EthernetBridge', {REGISTRY_URI}) <-> pcap 'va' (network interface through libpcap): EtherType 0x88b5 "
          "only, both ways; promiscuous on; MAC guard on; Ctrl+C to stop" in started,
          "the start line names the interface:\n" + started)
    check("promiscuity 1" in sh("ip", "-d", "link", "show", "va"), "--promiscuous makes va promiscuous while the bridge runs")
    world.start_peer("EthernetBridge")

    one_tag = tag(0x8100, 0x6005)  # priority 3, VLAN 5
    requests = [frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 1),
                frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 2, one_tag),
                frame(BROADCAST, DEVICE_MAC, EXPERIMENTAL, 60, 3, tag(0x8100, 0x0001)),
                frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 4, tag(0x88A8, 0x0064) + tag(0x8100, 0x0005)),
                frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 1500, 5),
                frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 1500, 6, one_tag)]
    round_trips(world, far, requests, "pcap")
    say("pcap: frames with no tag, one VLAN tag and two tags passed both ways with their tags")

    local = frame(PEER_MAC, OTHER_MAC, EXPERIMENTAL, 46, 7, one_tag)
    near.send(local)
    world.peer.wait_for(f"[peer] rx {local.hex()}")
    near.expect(answer_to(local), "another socket on the bridge's interface", outgoing=True)
    far.expect(answer_to(local), "the far end, for the frame of another socket")
    requests.append(local)
    say("pcap: a frame another socket sent on the bridge's interface reached the SIL Kit peer")

    # This computer sends from the interface's own address: forwarded, but not from a device.
    own = frame(PEER_MAC, interface_address("va"), EXPERIMENTAL, 46, 11, one_tag)
    near.send(own)
    world.peer.wait_for(f"[peer] rx {own.hex()}")
    near.expect(answer_to(own), "va's own address, for the answer", outgoing=True)
    requests.append(own)
    # Also from the address of another adapter of this computer (vb: the namespace is the computer).
    other_adapter = frame(PEER_MAC, interface_address("vb"), EXPERIMENTAL, 46, 12)
    round_trips(world, far, [other_adapter], "from another adapter of this computer")
    requests.append(other_adapter)

    far.send(frame(PEER_MAC, DEVICE_MAC, OTHER_ETHERTYPE, 46, 8))  # not let in
    last = frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 9)
    round_trips(world, far, [last], "pcap")
    requests.append(last)

    # The link down and up again: the monitor lines, and frames pass again afterwards.
    bridge.wait_for_link_values(["up"])  # the first line after the start: up, once
    sh("ip", "link", "set", "vb", "down")
    bridge.wait_for("[eth-bridge] interface va: link down")
    bridge.wait_for_link_values(["up", "down"])
    sh("ip", "link", "set", "vb", "up")
    bridge.wait_for("[eth-bridge] interface va: link up")
    bridge.wait_for_link_values(["up", "down", "up"])
    far.s.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)  # this script's own socket on vb: "network is down", once
    after = frame(PEER_MAC, DEVICE_MAC, EXPERIMENTAL, 46, 10)
    round_trips(world, far, [after], "pcap, after the link was down")
    requests.append(after)
    say("pcap: the link down and up again: the bridge said so, and frames pass again")

    check(bridge.stop() == 0, "the bridge stops with exit code 0:\n" + bridge.text())
    stats = statistics(bridge.text())
    check(stats["ext_to_silkit"] == len(requests) and stats["silkit_to_ext"] == len(requests),
          f"the bridge forwarded {len(requests)} frames each way: {stats}")
    check(stats["filtered_from_ext"] >= 1, f"the frame of another EtherType was filtered: {stats}")
    # From devices: every request but the one from va's address and the one from vb's, and the frame
    # of another EtherType. The frame another socket sent on va counts: libpcap does not tell that
    # it was sent here, and its address is no adapter's.
    check_counted_from_devices(stats, len(requests) - 2 + 1, 2, "pcap")
    check(stats["loop_suspected"] == 0 and stats["own_tx_dropped"] == 0 and "warning:" not in bridge.text(),
          f"nothing the bridge sent through libpcap came back to it:\n{bridge.text()}")
    say("pcap: what the bridge sent did not come back to it (loop_suspected=0, own_tx_dropped=0, no warning)")
    check("promiscuity 0" in sh("ip", "-d", "link", "show", "va"), "va is not promiscuous any more once the bridge has stopped")

    refused_like(world, "nope0", "Refused1",
                 r"no interface 'nope0' for --backend pcap\. Interfaces libpcap offers here: .*\bva\b.* "
                 r"\(run --list-targets --backend pcap\)\.", "an interface that is missing")
    refused_like(world, "any", "Refused2",
                 r"interface 'any' is not Ethernet \(pcap link type [0-9]+\): --backend pcap carries Ethernet frames only\. "
                 r"Choose an Ethernet interface \(run --list-targets --backend pcap\)\.", "libpcap's device for all interfaces")
    without = no_capability("net_raw")
    if without is None:
        not_checked("pcap", "setpriv", "the message when libpcap may not open the interface")
    else:
        refused_like(world, "va", "Refused3",
                     r"cannot open 'va' with libpcap \(pcap_activate: result -8, .*\)\. A network interface needs CAP_NET_RAW: "
                     rf"run 'sudo setcap cap_net_raw\+ep {re.escape(world.bridge_path)}' once, or run as root\.",
                     "without the capability", before=without)
    sh("ip", "link", "set", "va", "down")
    refused_like(world, "va", "Refused4",
                 r"cannot open 'va' with libpcap \(pcap_activate: result -9, .*\)\. The interface is down: bring it up with "
                 r"'sudo ip link set va up'\.", "an interface that is down")
    sh("ip", "link", "set", "va", "up")
    say("pcap: the messages for an interface that is missing, not Ethernet, not allowed, down")

    last_bridge = world.bridge("pcap", "va", ["--all-frames"], "LastBridge")
    last_bridge.wait_for("Ctrl+C to stop")
    check(re.search(r"^\[eth-bridge\] link link=\S+ device=[0-9a-f]{16} marked=1 shared=0$", last_bridge.text(), re.M) is not None,
          "the first link line has the device keys, with no other bridge on va:\n" + last_bridge.text())
    # Another backend on the same interface: the same device, so the two find each other.
    sharing = world.bridge("packet", "va", ["--all-frames"], "SharingBridge")
    sharing.wait_for("Ctrl+C to stop")
    first, second = last_bridge.p.pid, sharing.p.pid
    check(re.search(rf"^\[eth-bridge\] link link=\S+ device=[0-9a-f]{{16}} marked=1 shared=1 peers={first}$", sharing.text(), re.M)
          is not None, f"the second bridge finds the first (process {first}) at its start:\n" + sharing.text())
    last_bridge.wait_for(f" marked=1 shared=1 peers={second}")
    last_bridge.wait_for(f"[eth-bridge] warning: interface 'va' is also used by another vehicle-sil bridge (process {second}): ")
    listing = world.run([world.bridge_path, "--list-targets", "--backend", "pcap"])
    check(listing.wait() == 0 and re.search(rf"^  --interface va +up.*; in use by 2 vehicle-sil bridges \(processes "
                                            rf"{min(first, second)}, {max(first, second)}\)$", listing.text(), re.M) is not None,
          "--list-targets says that two bridges use va:\n" + listing.text())
    check(sharing.stop() == 0, "the second bridge stops with exit code 0:\n" + sharing.text())
    def _shared_cleared(lines: list[str]) -> bool:
        links = [line for line in lines if line.startswith("[eth-bridge] link ")]
        return bool(links) and links[-1].endswith(" marked=1 shared=0")

    last_bridge.wait_until(
        _shared_cleared,
        lambda _lines: "the first bridge's shared is not 0 again after the second stopped",
    )
    say("pcap: a packet bridge on the same interface: the two found each other, the list said so, and shared went back to 0")
    sh("ip", "link", "del", "va")
    code = last_bridge.wait()
    check(code == 1 and "[eth-bridge] FAIL: interface 'va' is gone (removed or renamed while the bridge ran)" in last_bridge.text()
          and "] stats silkit_to_ext=" in last_bridge.text(),
          f"the bridge fails (exit code 1, not {code}) when its interface is removed, with its statistics:\n{last_bridge.text()}")
    say("pcap: the interface removed while the bridge ran: FAIL and exit code 1")


def launch(world: World, backend: str = "packet", *, host: bool = False, dual: bool = False) -> None:
    # In dual mode only the TAP answers. The cable sees the first unknown unicast, then
    # learning the reply on the TAP must prevent subsequent copies on the cable.
    cable = None
    # packet: a veth pair is the cable, the bridge opens va and the device is at vb (--connect ETH_EXT=va).
    # tap: the bridge opens the TAP device vsil0 itself (--connect ETH_EXT=tap:vsil0) and the device is a socket on it.
    if backend == "tap" or host:
        interface, target = "vsil0", "tap:vsil0"
        make("ip", "tuntap", "add", "dev", "vsil0", "mode", "tap")
        make("ip", "link", "set", "vsil0", "up")
        far = Wire("vsil0")
        if host:
            interface, target = "", "none"
    if (not host and backend == "packet") or dual:
        interface, target = "va", "va"
        make("ip", "link", "add", "va", "type", "veth", "peer", "name", "vb")
        make("ip", "link", "set", "va", "up")
        make("ip", "link", "set", "vb", "up")
        if dual:
            cable = Wire("vb")
        else:
            far = Wire("vb")  # the device at the other end of the cable

    # The device answers each frame of the ECU (eth_bridge_it_ecu.cpp: from PEER_MAC to DEVICE_MAC), to the ECU.
    answered: list[bytes] = []
    done = threading.Event()

    def answer() -> None:
        while not done.is_set():
            got = far._receive(0.2)
            if got is None:
                continue
            data, kind = got
            if kind != PACKET_OUTGOING and data[:6] == DEVICE_MAC and data[6:12] == PEER_MAC and \
                    data[12:14] == EXPERIMENTAL.to_bytes(2, "big"):
                far.send(PEER_MAC + DEVICE_MAC + data[12:])
                answered.append(data)

    answering = threading.Thread(target=answer, daemon=True)
    answering.start()

    with open(os.path.join(world.work, "sim.yaml"), "w", encoding="utf-8") as f:
        f.write("vehicle_sil_simulation: 3\n"
                "registry_uri: silkit://127.0.0.1:0\n"
                "networks:\n"
                "  - name: ETH_EXT\n"
                "    kind: ethernet\n"
                "participants:\n"
                "  - name: Pinger\n"
                f"    command: [{json.dumps(world.args.ecu)}]\n")
    with open(os.path.join(world.work, "answers.yaml"), "w", encoding="utf-8") as f:
        f.write("vehicle_sil_scenario: 2\n"
                "steps:\n"
                "  - expect: { Pinger.answers: { ge: 3 } }\n"
                f"    within_ms: {int(WAIT * 1000)}\n")
    # The launcher finds the bridge on PATH (it is not next to vehicle_sil_launch in the build).
    env = dict(os.environ, PATH=os.path.dirname(world.bridge_path) + os.pathsep + os.environ.get("PATH", ""))
    selection: str | dict[str, str] = target
    if host:
        selection = {"virtual": "tap:vsil0"}
        if dual:
            selection["physical"] = target
    run_cmd = json.dumps({
        "command": "run",
        "intent": {
            "scenario": "answers.yaml",
            "speed": 1,
            "strict": True,
            "stop_at_ms": 600000,
            "late_tolerance_ms": 60000,
            "connect": {"ETH_EXT": selection},
        },
    })
    run = world.run([world.args.launch, "serve", "--once", "--log-dir", "logs", "sim.yaml"], env, stdin_line=run_cmd)
    code = run.wait(4 * WAIT)
    done.set()
    answering.join(5)
    text = run.text()
    events = [json.loads(line) for line in text.splitlines() if line.startswith("{\"event\":")]
    results = [e["result"] for e in events if e["event"] == "result"]
    check(code == 0 and len(results) == 1, f"the run passes (exit code 0, not {code}):\n{text}")
    result = results[0]
    check(result["result"] == "passed" and result["errors"] == 0 and result["warnings"] == 0 and result["notes"] == 0,
          f"the run passes without a finding (--strict):\n{text}")
    check(len(answered) >= 3, f"the ECU's frames reached the device at the other end ({len(answered)} answered):\n{text}")
    if cable:
        copies = []
        while (got := cable._receive(0.05)) is not None:
            data, kind = got
            if kind != PACKET_OUTGOING and data[:12] == DEVICE_MAC + PEER_MAC:
                copies.append(data[14])
        check(copies and copies[0] == answered[0][14] and len(copies) < len(answered),
              f"unknown frames flood but learned host unicast stays off the cable: {copies}, {len(answered)} answered")
    outside = result["outside"]
    if host:
        check(outside[0].get("virtual_target") == "tap:vsil0", f"missing host target: {outside}")
    check(len(outside) == 1 and {k: outside[0][k] for k in ("network", "target", "participant")}
          == {"network": "ETH_EXT", "target": target, "participant": "bridge.ETH_EXT"},
          f"the result says where ETH_EXT was connected:\n{outside}")
    check(isinstance(outside[0]["to_outside"], int) and outside[0]["to_outside"] >= 3
          and isinstance(outside[0]["from_outside"], int) and outside[0]["from_outside"] >= 3,
          f"the result counts the frames to the device and its answers:\n{outside}")
    counted = [e for e in events if e["event"] == "outside" and e["network"] == "ETH_EXT"]
    check(counted != [] and (counted[-1]["to_outside"], counted[-1]["from_outside"])
          == (outside[0]["to_outside"], outside[0]["from_outside"]),
          f"the last event outside has the result's counts:\n{counted}\n{outside}")
    bridge = [p for p in result["participants"] if p["name"] == "bridge.ETH_EXT"]
    check(len(bridge) == 1 and bridge[0]["for_network"] == "ETH_EXT" and bridge[0]["ended"] == "stopped"
          and bridge[0]["exit_code"] == 0, f"the launcher stopped the bridge at the end, with exit code 0:\n{bridge}")
    started = [e for e in events if e["event"] == "participant" and e.get("name") == "bridge.ETH_EXT" and e["state"] == "started"]
    expected = [world.bridge_path, "--network", "ETH_EXT", "--backend", backend]
    if interface:
        expected.extend(["--interface", interface])
    if host:
        expected.extend(["--host-interface", "vsil0"])
    expected.extend(["--src-mac", "02:00:00:00:00:01"])
    check(len(started) == 1 and started[0]["command"][:len(expected)] == expected,
          f"one bridge with the requested links and the ECU's MAC filter: {started}")
    bridge_lines = "\n".join(e["line"] for e in events if e["event"] == "log" and e.get("source") == "bridge.ETH_EXT")
    wanted = "<-> packet 'va' (network interface)" if backend == "packet" else "<-> tap 'vsil0' (TAP device in this computer)"
    if host:
        wanted = "vsil0"
    check(wanted in bridge_lines, f"the bridge opened the backend that the launcher passed, {backend}:\n{bridge_lines}")
    # The launcher reads the bridge's statistics lines (all in its log) and shows the last one, once.
    with open(os.path.join(world.work, "logs", "bridge.ETH_EXT.log"), encoding="utf-8") as f:
        logged = [line for line in f.read().splitlines() if "] stats " in line]
    check(logged != [] and [line for line in bridge_lines.splitlines() if "] stats " in line] == [logged[-1]],
          f"the bridge's last statistics line is shown once:\n{bridge_lines}")
    stats = statistics(bridge_lines)
    check(stats["silkit_to_ext"] >= 3 and stats["ext_to_silkit"] >= 3 and stats["loop_suspected"] == 0,
          f"the bridge forwarded the frames both ways: {stats}")
    check((stats["silkit_to_ext"], stats["ext_from_devices"]) == (outside[0]["to_outside"], outside[0]["from_outside"]),
          f"the result's counts are those of the bridge's last statistics line: {stats}, {outside}")
    say(f"launch: run --connect ETH_EXT={target} started the bridge, and the ECU got {len(answered)} answers from the device")


def inner(args: argparse.Namespace) -> None:
    # As root of the user namespace. A /tmp of its own: SIL Kit's local-domain sockets are paths there.
    r = subprocess.run(["mount", "-t", "tmpfs", "none", "/tmp"], capture_output=True, text=True)
    if r.returncode != 0:
        skip_no_namespace("mount -t tmpfs none /tmp: " + r.stderr.strip())
    make("ip", "link", "set", "lo", "up")
    world = World(args)
    try:
        if args.scenario == "tap":
            tap(world)
        elif args.scenario == "packet":
            packet(world)
        elif args.scenario == "launch":
            launch(world)
        elif args.scenario == "launch_tap":
            launch(world, "tap")
        elif args.scenario in ("launch_host", "launch_dual"):
            launch(world, host=True, dual=args.scenario == "launch_dual")
        else:
            pcap(world)
    finally:
        world.end()
    say("PASS")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--scenario", required=True, choices=("tap", "packet", "pcap", "launch", "launch_tap", "launch_host", "launch_dual"))
    parser.add_argument("--bridge", required=True, help="vehicle_sil_ethernet_bridge")
    parser.add_argument("--peer", required=True, help="eth_bridge_it_peer")
    parser.add_argument("--registry", required=True, help="sil-kit-registry")
    parser.add_argument("--launch", help="vehicle_sil_launch (launch)")
    parser.add_argument("--ecu", help="eth_bridge_it_ecu (launch)")
    parser.add_argument("--inner", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.scenario.startswith("launch") and not (args.launch and args.ecu):
        parser.error(f"--scenario {args.scenario} needs --launch and --ecu")
    args.bridge, args.peer, args.registry = (os.path.abspath(p) for p in (args.bridge, args.peer, args.registry))
    args.launch, args.ecu = (os.path.abspath(p) if p else p for p in (args.launch, args.ecu))
    if args.inner:
        inner(args)
    else:
        outer(args)


if __name__ == "__main__":
    main()
