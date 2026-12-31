#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Manage per-preset compiler snapshots. Registry reads are optional in CI."""

import argparse
import base64
import concurrent.futures
from datetime import datetime
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

import ci_msys2

from ci_cache_policy import PRESET_SPECS, read_ccache_stats, run_ccache_prune
from ci_ccache_archive import pack_archive, sha256, verify_archive
from ci_msys2 import DIGEST, HEX, encode, integer, load, matches, require, unique

CONFIG = Path(__file__).resolve().parents[1] / ".github/ccache-ci.json"
REPO = "rahanahu/vehicle-sil"
MAIN = "refs/heads/main"
ARCHIVE = "ccache.tar.zst"
CHANNEL = "channel.json"
FORMAT_EPOCH = 1
RESTORE_BACKDATE_SECONDS = 86400
MAX_TAG_PAGES = 100
MAX_TAG_PAGE_BYTES = 4 * 1024 * 1024
MAX_TOKEN_BYTES = 65536
ERRORS = (OSError, http.client.HTTPException, subprocess.SubprocessError, ValueError, TypeError,
          KeyError, IndexError, tarfile.TarError, EOFError, RecursionError, OverflowError)


class RegistryTransportError(OSError):
    """HTTP or network failure talking to the registry (never proves absence)."""

    def __init__(self, message, *, retryable=False):
        super().__init__(message)
        self.retryable = retryable


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _is_json_content_type(headers):
    raw = (headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
    return raw == "application/json" or (raw.endswith("+json") and "/" in raw)


def _parse_json_dict(headers, body):
    require(_is_json_content_type(headers), "unexpected registry content type")
    try:
        data = json.loads(body.decode("utf-8"), object_pairs_hook=unique)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("malformed registry JSON") from exc
    require(isinstance(data, dict), "expected JSON object from registry")
    return data


_MAX_CHUNK_LINE_BYTES = 8192
_MAX_TRAILER_LINES = 100
_MAX_TRAILER_BYTES = 65536
_TCHAR = rb"[!#$%&'*+\-.^_`|~0-9A-Za-z]"
_HTTP_FIELD_NAME_RE = re.compile(_TCHAR + rb"+")
_CHUNK_EXT_RE = re.compile(
    rb"(?:[ \t]*;[ \t]*" + _TCHAR + rb"+"
    rb"(?:[ \t]*=[ \t]*(?:" + _TCHAR + rb"+|"
    rb'"(?:[\t \x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"))?)+'
)
_HEX_BYTES_RE = re.compile(rb"[0-9A-Fa-f]+")


def _header_values(headers, name):
    if headers is None:
        return []
    if hasattr(headers, "get_all"):
        return list(headers.get_all(name) or ())
    if hasattr(headers, "items"):
        target = name.lower()
        return [v for k, v in headers.items() if isinstance(k, str) and k.lower() == target and v is not None]
    val = headers.get(name)
    return [val] if val is not None else []


def _parse_framing(headers):
    te_headers = _header_values(headers, "Transfer-Encoding")
    cl_headers = _header_values(headers, "Content-Length")
    if te_headers and cl_headers:
        raise RegistryTransportError("conflicting Transfer-Encoding and Content-Length headers")
    if te_headers:
        codings = []
        for raw in te_headers:
            if not isinstance(raw, str):
                raise RegistryTransportError("invalid Transfer-Encoding header")
            parts = [part.strip(" \t") for part in raw.split(",")]
            if not parts or any(not part for part in parts):
                raise RegistryTransportError("invalid Transfer-Encoding header")
            codings.extend(part.lower() for part in parts)
        if codings != ["chunked"]:
            raise RegistryTransportError("unsupported Transfer-Encoding header")
        return True, None
    if cl_headers:
        parsed = set()
        for raw in cl_headers:
            if not isinstance(raw, str):
                raise RegistryTransportError("invalid Content-Length header")
            parts = [part.strip(" \t") for part in raw.split(",")]
            if not parts or not all(len(part) <= 32 and re.fullmatch(r"[0-9]+", part) for part in parts):
                raise RegistryTransportError("invalid Content-Length header")
            parsed.update(int(part) for part in parts)
        if len(parsed) != 1:
            raise RegistryTransportError("conflicting Content-Length headers")
        return False, next(iter(parsed))
    return False, None


def _read_exact(raw_fp, size):
    parts = []
    remaining = size
    while remaining > 0:
        chunk = raw_fp.read(remaining)
        if not chunk:
            raise RegistryTransportError("truncated chunked HTTP response", retryable=True)
        parts.append(chunk)
        remaining -= len(chunk)
    return b"".join(parts)


def _read_crlf_line(raw_fp, max_line_bytes, label):
    line = raw_fp.readline(max_line_bytes + 1)
    if not line:
        raise RegistryTransportError("truncated chunked HTTP response", retryable=True)
    if len(line) > max_line_bytes:
        raise RegistryTransportError(f"oversized HTTP {label} line")
    if not line.endswith(b"\r\n"):
        if not line.endswith(b"\n"):
            raise RegistryTransportError("truncated chunked HTTP response", retryable=True)
        raise RegistryTransportError(f"invalid HTTP {label} line ending")
    if b"\r" in line[:-2]:
        raise RegistryTransportError(f"invalid HTTP {label} line")
    return line


def _read_chunked_strict(raw_fp, max_bytes):
    chunks = []
    total_bytes = 0
    while True:
        line = _read_crlf_line(raw_fp, _MAX_CHUNK_LINE_BYTES, "chunk-size")
        content = line[:-2]
        if b";" in content:
            size_raw, ext_rest = content.split(b";", 1)
            size_part = size_raw.rstrip(b" \t")
            if not _HEX_BYTES_RE.fullmatch(size_part):
                raise RegistryTransportError("invalid HTTP chunk size")
            if not _CHUNK_EXT_RE.fullmatch(b";" + ext_rest):
                raise RegistryTransportError("malformed chunk extension")
        else:
            size_part = content
            if not _HEX_BYTES_RE.fullmatch(size_part):
                raise RegistryTransportError("invalid HTTP chunk size")
        stripped_hex = size_part.lstrip(b"0") or b"0"
        if len(stripped_hex) > 16:
            raise RegistryTransportError("registry response exceeds size limit")
        chunk_size = int(stripped_hex, 16)
        if chunk_size == 0:
            break
        if chunk_size > max_bytes - total_bytes:
            raise RegistryTransportError("registry response exceeds size limit")
        chunks.append(_read_exact(raw_fp, chunk_size))
        total_bytes += chunk_size
        if _read_exact(raw_fp, 2) != b"\r\n":
            raise RegistryTransportError("invalid chunked HTTP terminator")
    trailer_lines = 0
    trailer_bytes = 0
    while True:
        line = _read_crlf_line(raw_fp, _MAX_CHUNK_LINE_BYTES, "trailer")
        if line == b"\r\n":
            break
        trailer_lines += 1
        trailer_bytes += len(line)
        if trailer_lines > _MAX_TRAILER_LINES or trailer_bytes > _MAX_TRAILER_BYTES:
            raise RegistryTransportError("oversized HTTP trailer section")
        trailer_content = line[:-2]
        if b":" not in trailer_content:
            raise RegistryTransportError("invalid HTTP trailer line")
        name, value = trailer_content.split(b":", 1)
        if not _HTTP_FIELD_NAME_RE.fullmatch(name):
            raise RegistryTransportError("invalid HTTP trailer field name")
        if name.lower() == b"link":
            raise RegistryTransportError("unexpected Link trailer")
        if any((b < 0x20 and b != 0x09) or b == 0x7F for b in value):
            raise RegistryTransportError("invalid HTTP trailer field value")
    return b"".join(chunks)


def _underlying_http_response(stream):
    if isinstance(stream, http.client.HTTPResponse):
        return stream
    if isinstance(stream, urllib.error.HTTPError) and isinstance(stream.fp, http.client.HTTPResponse):
        return stream.fp
    return None


def _read_bounded(stream, headers, max_bytes):
    is_chunked, declared_length = _parse_framing(headers)
    if is_chunked:
        http_resp = _underlying_http_response(stream)
        if http_resp is not None:
            raw_fp = http_resp.fp
            if raw_fp is None:
                raise RegistryTransportError("truncated chunked HTTP response", retryable=True)
            try:
                return _read_chunked_strict(raw_fp, max_bytes)
            finally:
                http_resp.close()
        raw_fp = stream.fp if isinstance(stream, urllib.error.HTTPError) else stream
        if raw_fp is None or not hasattr(raw_fp, "readline"):
            raise RegistryTransportError("unsupported chunked HTTP stream")
        return _read_chunked_strict(raw_fp, max_bytes)
    if declared_length is not None and declared_length > max_bytes:
        raise RegistryTransportError("registry response exceeds size limit")
    chunks = []
    remaining = max_bytes + 1
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    body = b"".join(chunks)
    if len(body) > max_bytes:
        raise RegistryTransportError("registry response exceeds size limit")
    if declared_length is not None and len(body) != declared_length:
        raise RegistryTransportError(
            f"incomplete HTTP response: expected {declared_length} bytes, got {len(body)}",
            retryable=True,
        )
    return body


def _http_get(opener, url, headers, *, timeout=12, max_bytes=MAX_TAG_PAGE_BYTES):
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        try:
            resp = opener.open(req, timeout=timeout)
        except ValueError as exc:
            raise RegistryTransportError(f"invalid HTTP response: {exc}") from exc
        except urllib.error.HTTPError as err:
            try:
                status = err.code
                resp_headers = err.headers
                body = _read_bounded(err, resp_headers, max_bytes)
            finally:
                err.close()
        else:
            with resp:
                status = resp.status
                resp_headers = resp.headers
                body = _read_bounded(resp, resp_headers, max_bytes)
    except RegistryTransportError:
        raise
    except (urllib.error.URLError, http.client.HTTPException, OSError) as err:
        raise RegistryTransportError(f"registry request failed: {err}", retryable=True) from err
    return status, resp_headers, body


def _parse_www_authenticate(headers):
    for header in headers.get_all("WWW-Authenticate") or []:
        stripped = header.strip()
        if match := re.match(r"(?i)^Bearer\s+(.+)$", stripped):
            params = {}
            rest = match.group(1)
            pos = 0
            while pos < len(rest):
                while pos < len(rest) and rest[pos] in " \t,":
                    pos += 1
                if pos >= len(rest):
                    break
                pm = re.match(r'([A-Za-z0-9_.-]+)=(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))', rest[pos:])
                if not pm:
                    params = None
                    break
                key = pm.group(1).lower()
                val = re.sub(r"\\(.)", r"\1", pm.group(2)) if pm.group(2) is not None else pm.group(3)
                params[key] = val
                pos += pm.end()
                if pos < len(rest) and rest[pos] not in " \t,":
                    params = None
                    break
            if params and "realm" in params:
                return "bearer", params
        if re.match(r"(?i)^Basic(?:\s|$)", stripped):
            return "basic", {}
    return None, {}


def _registry_basic_auth(host, auth_path=None):
    path = Path(auth_path) if auth_path else None
    if path is None and (configured := os.environ.get("ORAS_CONFIG")):
        path = Path(configured)
    if path is not None and path.is_file():
        data = load(path)
        auths = data.get("auths") if isinstance(data, dict) else None
        if isinstance(auths, dict):
            for key, entry in auths.items():
                if not isinstance(key, str) or not isinstance(entry, dict):
                    continue
                norm = key.removeprefix("https://").removeprefix("http://").split("/", 1)[0].lower()
                if norm != host.lower():
                    continue
                if isinstance(entry.get("auth"), str) and entry["auth"].strip():
                    raw = entry["auth"].strip()
                    decoded = base64.b64decode(raw, validate=True).decode("utf-8")
                    require(":" in decoded, "invalid registry auth entry")
                    return raw
                if isinstance(entry.get("username"), str) and isinstance(entry.get("password"), str):
                    pair = f"{entry['username']}:{entry['password']}".encode("utf-8")
                    return base64.b64encode(pair).decode("ascii")
    if token := os.environ.get("GHCR_TOKEN"):
        user = os.environ.get("GITHUB_ACTOR") or "x-access-token"
        return base64.b64encode(f"{user}:{token}".encode("utf-8")).decode("ascii")
    return None


def _fetch_bearer_token(opener, api_base, params, basic_auth, *, timeout=12):
    base_parsed = urllib.parse.urlsplit(api_base)
    realm_parsed = urllib.parse.urlsplit(params["realm"])
    require(realm_parsed.scheme == "https" and realm_parsed.netloc == base_parsed.netloc,
            "unexpected registry auth realm")
    query = urllib.parse.parse_qsl(realm_parsed.query, keep_blank_values=True)
    for key in ("service", "scope"):
        if key in params:
            query.append((key, params[key]))
    token_url = urllib.parse.urlunsplit((
        realm_parsed.scheme, realm_parsed.netloc, realm_parsed.path,
        urllib.parse.urlencode(query), "",
    ))
    token_headers = {"Accept": "application/json"}
    if basic_auth:
        token_headers["Authorization"] = f"Basic {basic_auth}"
    status, resp_headers, body = _http_get(opener, token_url, token_headers,
                                           timeout=timeout, max_bytes=MAX_TOKEN_BYTES)
    if status != 200:
        raise RegistryTransportError(
            f"registry token HTTP {status}", retryable=status in (429, 500, 502, 503, 504)
        )
    data = _parse_json_dict(resp_headers, body)
    require("errors" not in data, "registry token error response")
    token = data.get("token") or data.get("access_token")
    require(isinstance(token, str) and bool(token) and not any(c.isspace() for c in token),
            "invalid registry token")
    return token


_LINK_TCHAR_RE = re.compile(r"[A-Za-z0-9!#$%&'*+\-.^_`|~]+")
_ALLOWED_NON_NEXT_RELS = frozenset({"prev", "first", "last", "canonical"})


def _parse_link_header(header):
    """Parse one RFC 8288 Link header into [(href, params)] or raise ValueError."""
    s = header.strip()
    if not s:
        return []
    entries = []
    pos = 0
    n = len(s)
    while True:
        while pos < n and s[pos] in " \t":
            pos += 1
        require(pos < n and s[pos] == "<", "malformed Link header")
        pos += 1
        end_uri = s.find(">", pos)
        require(end_uri > pos, "malformed Link target")
        href = s[pos:end_uri]
        require(bool(href) and all(0x21 <= ord(c) <= 0x7E and c != "<" for c in href),
                "malformed Link target")
        pos = end_uri + 1
        params = []
        while True:
            while pos < n and s[pos] in " \t":
                pos += 1
            if pos >= n or s[pos] == ",":
                break
            require(s[pos] == ";", "malformed Link parameter")
            pos += 1
            while pos < n and s[pos] in " \t":
                pos += 1
            name_m = _LINK_TCHAR_RE.match(s, pos)
            require(name_m is not None, "malformed Link parameter name")
            key = name_m.group(0).lower()
            pos = name_m.end()
            while pos < n and s[pos] in " \t":
                pos += 1
            if pos < n and s[pos] == "=":
                pos += 1
                while pos < n and s[pos] in " \t":
                    pos += 1
                require(pos < n and s[pos] not in ",;", "missing Link parameter value")
                if s[pos] == '"':
                    pos += 1
                    chars = []
                    closed = False
                    while pos < n:
                        ch = s[pos]
                        if ch == "\\":
                            pos += 1
                            require(pos < n, "unterminated escape in Link parameter")
                            esc = s[pos]
                            require(esc == "\t" or 0x20 <= ord(esc) <= 0x7E, "invalid escape in Link parameter")
                            chars.append(esc)
                            pos += 1
                        elif ch == '"':
                            pos += 1
                            closed = True
                            break
                        else:
                            require(ch == "\t" or 0x20 <= ord(ch) <= 0x7E, "invalid char in Link parameter")
                            chars.append(ch)
                            pos += 1
                    require(closed, "unterminated quoted string in Link parameter")
                    val = "".join(chars)
                else:
                    val_m = _LINK_TCHAR_RE.match(s, pos)
                    require(val_m is not None, "malformed Link parameter value")
                    val = val_m.group(0)
                    pos = val_m.end()
            else:
                val = None
            params.append((key, val))
        entries.append((href, params))
        if pos >= n:
            break
        require(s[pos] == ",", "malformed Link separator")
        pos += 1
        while pos < n and s[pos] in " \t":
            pos += 1
        require(pos < n, "trailing comma in Link header")
    return entries


def _parse_next_link(headers, current_url, api_base, expected_path):
    next_links = []
    for header in _header_values(headers, "Link"):
        require(isinstance(header, str), "malformed Link header")
        if not header.strip():
            continue
        for href, params in _parse_link_header(header):
            require(all(key != "rel*" for key, _ in params), "unsupported Link rel* parameter")
            rel_params = [val for key, val in params if key == "rel"]
            require(len(rel_params) == 1 and rel_params[0] is not None, "missing or duplicate Link rel parameter")
            rels = rel_params[0].lower().split()
            require(bool(rels), "empty Link rel parameter")
            rel_set = set(rels)
            if "next" in rel_set:
                require(rel_set <= {"next", "last"}, "ambiguous Link next relation")
                next_links.append(href)
            else:
                require(rel_set <= _ALLOWED_NON_NEXT_RELS, "unrecognized Link relation")
    require(len(next_links) <= 1, "ambiguous tag pagination")
    if not next_links:
        return None
    next_url = urllib.parse.urljoin(current_url, next_links[0])
    base_parsed = urllib.parse.urlsplit(api_base)
    next_parsed = urllib.parse.urlsplit(next_url)
    require(next_parsed.scheme == "https" and next_parsed.netloc == base_parsed.netloc
            and next_parsed.path == expected_path and not next_parsed.fragment,
            "unexpected tag pagination link")
    return next_url


def _validate_tags_200(headers, body, repo_path):
    data = _parse_json_dict(headers, body)
    require("errors" not in data, "registry returned errors in HTTP 200 tag list")
    require(data.get("name") == repo_path, "unexpected repository name in tag list")
    page_tags = data.get("tags")
    require(isinstance(page_tags, list)
            and all(type(t) is str and matches(r"[\w][\w.-]{0,127}", t) for t in page_tags),
            "invalid tag list payload")
    return page_tags


def _validate_tags_404(headers, body):
    require(not _header_values(headers, "Link"), "contradictory Link header on 404 tags response")
    data = _parse_json_dict(headers, body)
    require(set(data.keys()) == {"errors"}, "unexpected fields in 404 error envelope")
    errors = data["errors"]
    require(isinstance(errors, list) and bool(errors)
            and all(isinstance(item, dict) and item.get("code") == "NAME_UNKNOWN" for item in errors),
            "404 error does not confirm repository absence")


def read_config(path=CONFIG):
    c = load(path)
    require(set(c) == {"schema", "ccache_source", "publish_enabled", "publish_epoch", "registry",
                       "channel_tag", "retention_count"}, "unexpected config keys")
    require(integer(c["schema"]) == 1 and type(c["publish_enabled"]) is bool
            and c["ccache_source"] in ("cache", "ghcr"), "invalid ccache settings")
    require(c["registry"] == f"ghcr.io/{REPO}-ccache-ci" and c["channel_tag"] == "current",
            "unexpected registry or channel")
    integer(c["publish_epoch"])
    integer(c["retention_count"], 2)
    return c


def validate_compat(identity):
    preset = identity["preset"]
    windows = PRESET_SPECS[preset][1]
    keys = {"preset", "os", "arch", "compiler_hash", "ccache_major_minor", "format_epoch"}
    if windows:
        keys.update(("msys2_source", "msys2_env_id_or_pkg_hash"))
        source = identity["msys2_source"]
        require(source in ("cache", "lockfile") and matches(
            r"[0-9a-f]{16}" if source == "lockfile" else r"[0-9a-f]{12}",
            identity["msys2_env_id_or_pkg_hash"]), "invalid Windows environment")
    require(set(identity) == keys and identity["os"] == ("Windows" if windows else "Linux")
            and identity["arch"] in ("X64", "ARM64")
            and matches(r"[a-f0-9]{12}", identity["compiler_hash"])
            and matches(r"[0-9]+\.[0-9]+", identity["ccache_major_minor"]), "invalid compatibility tuple")
    integer(identity["format_epoch"])
    return identity


def runner_identity():
    env = os.environ
    version = subprocess.check_output(["ccache", "--version"], text=True).splitlines()[0]
    match = re.search(r"\b(\d+\.\d+)", version)
    require(match, "cannot identify ccache")
    identity = dict(preset=env["CCACHE_PRESET"], os=env["RUNNER_OS"], arch=env["RUNNER_ARCH"],
                    compiler_hash=env["COMPILER_HASH"], ccache_major_minor=match[1], format_epoch=FORMAT_EPOCH)
    if identity["os"] == "Windows":
        source = env["MSYS2_SOURCE"]
        actual = env["MSYS2_ID"]
        if source == "lockfile":
            require(actual == env["ADOPTED_ID"], "unadopted MSYS2 pair")
        identity.update(msys2_source=source, msys2_env_id_or_pkg_hash=actual)
    return validate_compat(identity)


def check_compat(entry, identity):
    return validate_compat(entry["compat"]) == validate_compat(identity)


def timestamp(value):
    require(matches(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", value), "invalid publication time")
    return datetime.fromisoformat(value)


def valid_build(*, ref, ctest_filter, identity, cacheable, misses, measured_zstd_bytes):
    return (ref == MAIN and ctest_filter == "" and type(cacheable) is int and cacheable > 0
            and type(misses) is int and 0 <= misses <= cacheable and type(measured_zstd_bytes) is int
            and 0 < measured_zstd_bytes <= PRESET_SPECS[identity["preset"]][0])


def decide_upload(*, current_cpp_hash, entry, status, **build):
    if (status not in ("ok", "missing") or (status == "missing" and entry is not None)
            or not matches(r"[0-9a-f]{16}", current_cpp_hash) or not valid_build(**build)):
        return False
    return (entry is None or not check_compat(entry, build["identity"])
            or (current_cpp_hash != entry["cpp_hash"] and build["misses"] >= 1))


def validate_entry(preset, entry, *, staged=True):
    fields = {"archive_sha256", "size_bytes", "compat", "cpp_hash", "source_sha", "source_run_id",
              "source_run_number", "run_attempt", "publish_epoch"}
    if staged:
        fields.update(("digest", "published_at"))
        require(matches(DIGEST, entry["digest"]), "invalid snapshot digest")
        timestamp(entry["published_at"])
    require(set(entry) == fields and validate_compat(entry["compat"])["preset"] == preset
            and matches(HEX, entry["archive_sha256"]) and matches(r"[0-9a-f]{16}", entry["cpp_hash"])
            and matches(r"[0-9a-f]{40}", entry["source_sha"])
            and integer(entry["size_bytes"]) <= PRESET_SPECS[preset][0]
            and integer(entry["run_attempt"]) == 1, "invalid snapshot metadata")
    for key in ("source_run_id", "source_run_number", "publish_epoch"):
        integer(entry[key])
    return entry


def inspect_channel(channel):
    require(set(channel) == {"schema", "sequence", "source_run_number", "publish_epoch", "presets", "history"}
            and integer(channel["schema"]) == 1 and isinstance(channel["history"], list), "invalid channel")
    sequence = integer(channel["sequence"])
    high = integer(channel["source_run_number"])
    epoch = integer(channel["publish_epoch"])
    presets = channel["presets"]
    require(isinstance(presets, dict) and presets, "empty channel")
    for preset, entry in presets.items():
        validate_entry(preset, entry)
        require(entry["source_run_number"] <= high and entry["publish_epoch"] == epoch,
                "inconsistent run or epoch")
    seen = set()
    for item in channel["history"]:
        require(set(item) == {"digest", "sequence", "source_run_number"}
                and matches(DIGEST, item["digest"]) and item["digest"] not in seen
                and integer(item["sequence"]) == sequence - 1
                and integer(item["source_run_number"]) <= high, "invalid channel history")
        seen.add(item["digest"])
        sequence, high = item["sequence"], item["source_run_number"]
    return channel


def generation(config, current, base_digest, presets, high):
    history = []
    if current is not None:
        inspect_channel(current)
        require(current["publish_epoch"] == config["publish_epoch"] and matches(DIGEST, base_digest),
                "invalid base epoch or digest")
        history = [dict(digest=base_digest, sequence=current["sequence"],
                        source_run_number=current["source_run_number"]), *current["history"]]
    else:
        require(not base_digest, "unexpected bootstrap digest")
    return inspect_channel(dict(schema=1, sequence=current["sequence"] + 1 if current else 1,
                                publish_epoch=config["publish_epoch"], source_run_number=high, presets=presets,
                                history=history[:config["retention_count"] - 1]))


def build_channel_manifest(config, current, base_digest, batch):
    require(isinstance(batch, dict) and batch, "empty candidate batch")
    runs = {(e["source_run_number"], e["source_run_id"], e["source_sha"]) for e in batch.values()}
    require(len(runs) == 1, "mixed source runs")
    number = runs.pop()[0]
    require(current is None or number > current["source_run_number"], "stale source run")
    return generation(config, current, base_digest, {**(current["presets"] if current else {}), **batch}, number)


def plan_rollback(config, current, base_digest, target_digest, target):
    inspect_channel(target)
    require(target["publish_epoch"] == config["publish_epoch"] and
            dict(digest=target_digest, sequence=target["sequence"], source_run_number=target["source_run_number"])
            in current["history"], "rollback target outside retained history")
    return generation(config, current, base_digest, target["presets"], current["source_run_number"])


def validate_publish_guard(config, live, live_digest, base_digest, base_sequence, candidate,
                           target_digest="", target=None):
    inspect_channel(candidate)
    require(live_digest == base_digest and integer(base_sequence, 0) == (live["sequence"] if live else 0),
            "live channel changed")
    if target_digest:
        expected = plan_rollback(config, live, base_digest, target_digest, target)
    else:
        batch = {k: v for k, v in candidate["presets"].items()
                 if v["source_run_number"] == candidate["source_run_number"]}
        expected = build_channel_manifest(config, live, base_digest, batch)
    require(candidate == expected, "candidate does not extend the live channel")


class Registry:
    """Fetch only a single digest-bound blob. Never unpack ORAS-provided filenames."""

    def __init__(self, config, *, layout=None, anonymous=False):
        self.layout = Path(layout).resolve() if layout else None
        self.repo = self.layout.name if self.layout else config["registry"]
        self.tag = config["channel_tag"]
        self.flags = ["--oci-layout"] if layout else []
        self.anonymous = anonymous
        self.auth_path = None
        if self.layout:
            self.host = ""
            self.repo_path = ""
            self.api_base = ""
        else:
            self.host, self.repo_path = self.repo.split("/", 1)
            self.api_base = f"https://{self.host}"
        if not layout and not anonymous and (auth := os.environ.get("ORAS_CONFIG")):
            require(self.repo == f"ghcr.io/{REPO}-ccache-ci", "unexpected authenticated registry")
            self.auth_path = Path(auth)
            self.flags = ["--registry-config", auth]

    def tagged(self, tag, cwd=None):
        # Keep colons in temporary directory names out of ORAS's tag syntax.
        repo = os.path.relpath(self.layout, cwd) if self.layout and cwd else self.repo
        return f"{repo}:{tag}"

    def run(self, *args, cwd=None, timeout=12):
        if not self.layout and not self.anonymous:
            require(self.flags and Path(self.flags[-1]).is_file(), "missing private registry credentials")
        if self.layout and cwd is None:
            cwd = self.layout.parent
        with tempfile.TemporaryDirectory() as tmp:
            flags = self.flags
            if not self.layout and not self.anonymous and args[0] in ("resolve", "repo"):
                # ORAS hides HTTP status behind some registry errors. Keep the
                # trace in memory only and never log or return it to the workflow.
                flags = [*flags, "--debug"]
            if self.anonymous:
                auth = Path(tmp) / "config.json"
                auth.write_bytes(b'{"auths":{}}')
                flags = [*flags, "--registry-config", str(auth)]
            return subprocess.run(["oras", *args, *flags], cwd=cwd, capture_output=True,
                                  check=True, timeout=timeout).stdout

    def missing(self, error, *, tags=False):
        # ORAS 1.3 normalizes registry codes to lower-case words and can omit
        # the HTTP status. Only accept complete, known diagnostics for this call.
        trace = (error.stderr or b"").decode(errors="replace").strip()
        if self.layout:
            return not tags and trace == "Error: failed to resolve digest: not found"
        if self.anonymous:
            return False
        prefix = "Error response from registry: "
        repo = self.repo.removeprefix("ghcr.io/")
        method, path = ("GET", "tags/list") if tags else ("HEAD", f"manifests/{self.tag}")
        # A challenge can precede the final authenticated request. Require the
        # last response to be a 404 for the precise manifest or tags endpoint.
        responses = re.findall(r'<-- Response #(\d+)\s+< Response Status: "([^"]+)"', trace)
        if not responses or responses[-1][1] != "404 Not Found":
            return False
        url = f"https://ghcr.io/v2/{repo}/{path}"
        request = f'--> Request #{responses[-1][0]}\n> Request URL: "{url}"\n> Request method: "{method}"'
        if request not in trace:
            return False
        message = trace.splitlines()[-1]
        missing = {
            "name unknown: repository name not known to registry",
            f'{method} "https://ghcr.io/v2/{repo}/{path}": response status code 404: Not Found',
        }
        if not tags:
            missing.update(("manifest unknown: manifest unknown", "manifest unknown: manifest not found",
                            f"failed to resolve digest: {self.tagged(self.tag)}: not found"))
        return message.startswith(prefix) and message[len(prefix):] in missing

    def list_tags(self, *, timeout=12):
        if self.layout:
            try:
                tags = self.run("repo", "tags", self.repo, timeout=timeout).decode().splitlines()
            except subprocess.CalledProcessError as tags_error:
                if not self.missing(tags_error, tags=True):
                    raise
                return []
            require(all(matches(r"[\w][\w.-]{0,127}", t) for t in tags), "invalid layout tag")
            return tags
        basic_auth = None if self.anonymous else _registry_basic_auth(self.host, self.auth_path)
        if not self.anonymous:
            require(self.repo == f"ghcr.io/{REPO}-ccache-ci", "unexpected authenticated registry")
            require(basic_auth, "missing private registry credentials")
        opener = urllib.request.build_opener(
            _NoRedirect(),
            urllib.request.ProxyHandler(),
            urllib.request.HTTPSHandler(context=ssl.create_default_context()),
        )
        expected_path = f"/v2/{self.repo_path}/tags/list"
        url = f"{self.api_base}{expected_path}"
        seen_urls = set()
        seen_tags = set()
        all_tags = []
        auth_header = None
        for page in range(MAX_TAG_PAGES):
            require(url not in seen_urls, "cyclic tag pagination")
            seen_urls.add(url)
            req_headers = {"Accept": "application/json"}
            if auth_header:
                req_headers["Authorization"] = auth_header
            status, resp_headers, body = _http_get(opener, url, req_headers, timeout=timeout)
            if status == 401:
                scheme, params = _parse_www_authenticate(resp_headers)
                if scheme == "bearer":
                    token = _fetch_bearer_token(opener, self.api_base, params, basic_auth, timeout=timeout)
                    auth_header = f"Bearer {token}"
                elif scheme == "basic" and basic_auth:
                    auth_header = f"Basic {basic_auth}"
                else:
                    raise RegistryTransportError("registry HTTP 401", retryable=False)
                req_headers["Authorization"] = auth_header
                status, resp_headers, body = _http_get(opener, url, req_headers, timeout=timeout)
            if status == 404:
                require(page == 0, "inconsistent tag pagination")
                require(self.anonymous or auth_header is not None,
                        "unauthenticated 404 cannot prove absence")
                _validate_tags_404(resp_headers, body)
                return []
            if status != 200:
                raise RegistryTransportError(
                    f"registry HTTP {status}", retryable=status in (429, 500, 502, 503, 504)
                )
            require(self.anonymous or auth_header is not None,
                    "unauthenticated tag list cannot prove absence")
            page_tags = _validate_tags_200(resp_headers, body, self.repo_path)
            next_url = _parse_next_link(resp_headers, url, self.api_base, expected_path)
            require(len(page_tags) == len(set(page_tags)) and seen_tags.isdisjoint(page_tags),
                    "duplicate tags in pagination")
            require(bool(page_tags) or next_url is None, "empty page with next link")
            seen_tags.update(page_tags)
            all_tags.extend(page_tags)
            if next_url is None:
                return all_tags
            url = next_url
        raise ValueError("too many tag list pages")

    def resolve(self):
        try:
            digest = self.run("resolve", self.tagged(self.tag)).decode().strip()
        except subprocess.CalledProcessError as exc:
            if not self.missing(exc):
                raise
            tags = self.list_tags()
            require(self.tag not in tags, "inconsistent current tag")
            return ""
        require(matches(DIGEST, digest), "invalid channel digest")
        return digest

    def fetch(self, digest, path, limit, expected=None):
        require(matches(DIGEST, digest), "invalid manifest digest")
        raw = self.run("manifest", "fetch", f"{self.repo}@{digest}")
        require("sha256:" + hashlib.sha256(raw).hexdigest() == digest, "manifest hash mismatch")
        layers = json.loads(raw, object_pairs_hook=unique)["layers"]
        require(isinstance(layers, list) and len(layers) == 1, "unexpected layer count")
        layer = layers[0]
        blob = layer["digest"]
        require(matches(DIGEST, blob) and 0 < integer(layer["size"]) <= limit, "invalid layer")
        if expected:
            require(blob == "sha256:" + expected and layer["size"] == limit, "snapshot descriptor mismatch")
        self.run("blob", "fetch", "-o", str(path), f"{self.repo}@{blob}", timeout=180 if expected else 12)
        require(path.stat().st_size == layer["size"] and "sha256:" + sha256(path) == blob,
                "invalid layer contents")

    def channel(self, digest, validator=inspect_channel):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / CHANNEL
            self.fetch(digest, path, 65536)
            return validator(load(path))

    def snapshot(self, preset, entry, *, relay=None, verify_zstd=True):
        validate_entry(preset, entry)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ARCHIVE
            self.fetch(entry["digest"], path, entry["size_bytes"], entry["archive_sha256"])
            if verify_zstd:
                verify_archive(path, entry["archive_sha256"], PRESET_SPECS[preset][0], objects_only=True)
            if relay:
                relay.mkdir()
                shutil.move(path, relay / ARCHIVE)


def transport_error(error):
    if isinstance(error, (subprocess.TimeoutExpired, FileNotFoundError, RegistryTransportError)):
        return True
    return (isinstance(error, subprocess.CalledProcessError) and error.cmd[0] == "oras"
            and not re.search(rb"mismatch|checksum|verification failed|invalid digest|unexpected EOF",
                              error.stderr or b"", re.I))


def retry(operation):
    for attempt in range(3):
        try:
            return operation()
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, RegistryTransportError) as error:
            if isinstance(error, RegistryTransportError) and not error.retryable:
                raise
            if attempt == 2 or not transport_error(error):
                raise
            time.sleep(2 ** attempt)


def resolve_channel(registry):
    try:
        digest = retry(registry.resolve)
        if not digest:
            print("::warning::No ccache channel yet")
            return dict(channel_json={}, channel_status="missing", channel_run_number=0)
        channel = retry(lambda: registry.channel(digest))
        return dict(
            channel_json=channel["presets"],
            channel_status="ok",
            channel_run_number=integer(channel["source_run_number"]),
        )
    except ERRORS as error:
        status = "unavailable" if transport_error(error) else "corrupt"
        print(f"::warning::Cannot read ccache channel ({status}), building cold")
        return dict(channel_json={}, channel_status=status, channel_run_number=0)


def scheduled_presets(env):
    # Matrix and standalone jobs use the same changes outputs as the build gates.
    if env["DOCS_ONLY"] == "true" or env["CTEST_FILTER"] == r"^schema\.":
        return set()
    matrix = json.loads(env["PRESETS"])
    require(isinstance(matrix, list) and all(p in PRESET_SPECS and p.startswith("linux-")
                                            for p in matrix), "unexpected Linux matrix")
    result = set(matrix)
    if env["TSAN"] == "true":
        result.add("linux-clang-tsan")
    if env["FULL"] == "true":
        result.add("linux-oldest-cmake")
    if env["WINDOWS"] == "true" and (matrix or not env["CTEST_FILTER"]):
        result.add("windows-mingw-release")
    if env["WINDOWS_CONTROL"] == "true":
        result.add("windows-mingw-control")
    return result


def parse_preset_filter(raw):
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return None
    if text.startswith("["):
        items = json.loads(text)
        require(isinstance(items, list) and all(type(p) is str for p in items), "invalid preset filter")
    else:
        items = [part.strip() for part in text.split(",")]
        require(all(items), "invalid preset filter")
    require(all(p in PRESET_SPECS for p in items), "unexpected preset in filter")
    return set(items)


def fetch_snapshots(registry, presets, root, *, verify=False):
    result = resolve_channel(registry)
    entries = result["channel_json"]
    ready, rejected = [], []
    if verify:
        require(set(entries) == set(PRESET_SPECS), "incomplete private channel")
    targets = sorted(presets & entries.keys())

    def fetch_one(preset):
        try:
            retry(lambda: registry.snapshot(preset, entries[preset], relay=root / preset, verify_zstd=not verify))
            return preset, None
        except ERRORS as exc:
            return preset, exc

    if len(targets) <= 1:
        outcomes = [fetch_one(preset) for preset in targets]
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(5, len(targets))) as pool:
            outcomes = list(pool.map(fetch_one, targets))
    for preset, exc in outcomes:
        if exc is None:
            ready.append(preset)
            continue
        if verify:
            raise exc
        if not transport_error(exc):
            rejected.append(preset)
        print(f"::warning::Cannot relay {preset}, building cold")
    if verify:
        (root / CHANNEL).write_text(encode(entries), encoding="utf-8")
    return dict(**result, ready=ready, rejected=rejected)


def restore(archive, identity, status, entry, destination):
    # Only ever clear the disposable workspace cache. Extraction publishes a fresh directory atomically.
    require(destination == Path.cwd() / ".ccache", "unexpected restore destination")
    if destination.is_symlink():
        destination.unlink()
    elif destination.exists():
        shutil.rmtree(destination)
    result = dict(ccache_restore_corrupt=False, snapshot_restored=False)
    try:
        if status in ("ok", "missing") and (entry is None or not check_compat(entry, identity)):
            print("::warning::No compatible compiler snapshot")
        elif status in ("unknown", "unavailable"):
            print("::warning::Channel unavailable, building cold")
        else:
            require(status == "ok", "invalid channel")
            require(archive.is_file() and not archive.is_symlink()
                    and archive.stat().st_size == entry["size_bytes"], "missing or incomplete relay")
            verify_archive(archive, entry["archive_sha256"], PRESET_SPECS[identity["preset"]][0],
                           destination, objects_only=True, backdate_seconds=RESTORE_BACKDATE_SECONDS)
            result["snapshot_restored"] = True
            return result
    except ERRORS:
        result["ccache_restore_corrupt"] = True
        print("::warning::REJECTED compiler snapshot, building cold and suppressing publication")
    destination.mkdir()
    return result


def probe(cache, preset, run_id, *, verify):
    """Include two run-specific units so a cold restore cannot pass by warming itself."""
    cc = "clang" if preset.startswith("linux-clang-") else "gcc"
    cxx = "clang++" if cc == "clang" else "g++"
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        settings = root / "empty.conf"
        settings.touch()
        env = {k: v for k, v in os.environ.items() if not k.startswith("CCACHE_")}
        env.update(CCACHE_DIR=str(cache.resolve()), CCACHE_CONFIGPATH=str(settings),
                   CCACHE_COMPILERCHECK="content", CCACHE_NOHASHDIR="1", CCACHE_MAXSIZE="0")
        (root / "one.c").write_text(f"long long one(void) {{return {integer(run_id)}LL;}}\n")
        (root / "two.cpp").write_text(f'const char *two() {{return "{preset}-{run_id}";}}\n')

        def compile_pair():
            subprocess.run(["ccache", "-z"], env=env, cwd=root, check=True, capture_output=True)
            for compiler, src in ((cc, "one.c"), (cxx, "two.cpp")):
                subprocess.run(["ccache", compiler, "-c", src], cwd=root, env=env, check=True)
            stats = read_ccache_stats(env=env)
            require(stats and stats.cacheable == 2, "expected two cacheable probe calls")
            return stats

        stats = compile_pair()
        if verify:
            require(stats.direct_hits == 2 and stats.misses == 0, "expected two restored direct hits")
            (root / "one.c").write_text(f"long long one(void) {{return -{run_id}LL;}}\n")
            stats = compile_pair()
            require(stats.direct_hits == stats.misses == 1, "expected exactly one edited miss")
            print(f"{preset}: restored 2/2 direct hits, edit 1 hit + 1 miss")


def _load_adopted_msys2_lock(settings, msys2_lockfile=None):
    lock_path = msys2_lockfile or os.environ.get("MSYS2_LOCKFILE")
    if lock_path:
        lock = ci_msys2.load(Path(lock_path))
    else:
        _sha, lock, _hist = ci_msys2.fetch_lock_from_git(branch=settings["lock_branch"])
        require(lock is not None, "missing adopted MSYS2 lockfile")
    return ci_msys2.validate_lock(
        lock,
        expected_recipe_version=settings["recipe_version"],
        repo_base_url=settings["repo_base_url"],
        fallback_base_url=settings["base_installer_fallback_base_url"],
    )


def verify_restored(root, presets, *, msys2_lockfile=None):
    entries = load(root / CHANNEL)
    for preset in sorted(presets):
        entry = validate_entry(preset, entries[preset])
        windows = PRESET_SPECS[preset][1]
        compiler = "g++.exe" if windows else ("clang++" if preset.startswith("linux-clang-") else "g++")
        banner = subprocess.check_output([compiler, "--version"]).splitlines()[0] + b"\n"
        os.environ.update(CCACHE_PRESET=preset, COMPILER_HASH=hashlib.sha256(banner).hexdigest()[:12])
        if windows:
            settings = ci_msys2.read_config()
            profile = preset.removeprefix("windows-mingw-")
            if settings["ci_source"] == "lockfile":
                lock = _load_adopted_msys2_lock(settings, msys2_lockfile=msys2_lockfile)
                adopted_id = lock["env_id"]
                existing_source = os.environ.get("MSYS2_SOURCE")
                if existing_source is not None:
                    require(existing_source == "lockfile",
                            f"MSYS2_SOURCE mismatch: env has {existing_source!r}, expected 'lockfile'")
                existing_msys2_id = os.environ.get("MSYS2_ID")
                if existing_msys2_id is not None:
                    require(existing_msys2_id == adopted_id,
                            f"MSYS2_ID mismatch: env has {existing_msys2_id!r}, adopted lockfile has {adopted_id!r}")
                existing_adopted_id = os.environ.get("ADOPTED_ID")
                if existing_adopted_id is not None:
                    require(existing_adopted_id == adopted_id,
                            f"ADOPTED_ID mismatch: env has {existing_adopted_id!r}, adopted lockfile has {adopted_id!r}")
                installed = subprocess.check_output(["pacman", "-Q"], text=True)
                actual_packages_hash = ci_msys2.sha(ci_msys2.encode(
                    ci_msys2.normalize_packages(installed, profile, lock["recipe_version"])
                ))
                expected_packages_hash = lock["profiles"][profile]["packages_hash"]
                require(actual_packages_hash == expected_packages_hash,
                        f"installed MSYS2 packages_hash {actual_packages_hash} != adopted {profile} {expected_packages_hash}")
                os.environ.update(MSYS2_SOURCE="lockfile", MSYS2_ID=adopted_id, ADOPTED_ID=adopted_id)
            else:
                require(settings["ci_source"] == "cache", "expected the bootstrap Windows toolchain")
                os.environ.update(MSYS2_SOURCE="cache", MSYS2_ID=ci_msys2.config_outputs(settings)[profile + "_pkg_hash"])
        actual = runner_identity()
        require(check_compat(entry, actual),
                f"incompatible verification toolchain for {preset}: expected={entry['compat']} actual={actual}")
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "restored"
            verify_archive(root / preset / ARCHIVE, entry["archive_sha256"], PRESET_SPECS[preset][0],
                           dest, objects_only=True)
            probe(dest, preset, entry["source_run_id"], verify=True)
    return dict(verified=sorted(presets))


def validate_local():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        cache = root / "original"
        restored = root / "restored"
        tools = (shutil.which("ccache"), shutil.which("gcc") or shutil.which("clang"),
                 shutil.which("g++") or shutil.which("clang++"))
        env = {k: v for k, v in os.environ.items() if not k.startswith("CCACHE_")}
        settings = root / "empty.conf"
        settings.touch()
        env.update(CCACHE_DIR=str(cache), CCACHE_CONFIGPATH=str(settings), CCACHE_TEMPDIR=str(root / "tmp"))

        def compile_pair():
            subprocess.run(["ccache", "-z"], env=env, cwd=root, check=True, capture_output=True)
            for compiler, src in zip(tools[1:], ("one.c", "two.cpp")):
                subprocess.run(["ccache", compiler, "-c", src], cwd=root, env=env, check=True)
            return read_ccache_stats(env=env)

        if all(tools):
            (root / "one.c").write_text("int one(void) {return 1;}\n")
            (root / "two.cpp").write_text("int two() {return 2;}\n")
            require(compile_pair().misses == 2, "expected two cold misses")
            run_ccache_prune(ccache_bin="ccache", evict_age="600s", env=env)
        else:
            print("ccache or compiler unavailable, testing archive only")
            (cache / "0").mkdir(parents=True)
            (cache / "0" / ("a" * 31 + "R")).write_bytes(b"example")
        path = root / ARCHIVE
        cap = PRESET_SPECS["linux-gcc-debug"][0]
        info = pack_archive(cache, path, cap)
        verify_archive(path, info["archive_sha256"], cap, restored)
        if all(tools):
            env["CCACHE_DIR"] = str(restored)
            require(compile_pair().direct_hits == 2, "restore did not produce two direct hits")
            (root / "one.c").write_text("int one(void) {return 3;}\n")
            stats = compile_pair()
            require(stats.direct_hits == stats.misses == 1, "edit should invalidate one unit")
        return dict(verified=True, compiler_tested=all(tools))


def write_outputs(result):
    print(encode(result))
    if output := os.environ.get("GITHUB_OUTPUT"):
        if os.name == "nt" and output.startswith("/"):
            output = subprocess.check_output(["cygpath", "-m", output], text=True).strip()
        with open(output, "a", encoding="utf-8") as stream:
            for key, value in result.items():
                print(f"{key}={value if isinstance(value, str) else encode(value)}", file=stream)


def execute(args):
    config = read_config(args.config)
    cmd = args.command
    if cmd == "read-config":
        return {("ccache_" + k if k != "ccache_source" else k): v for k, v in config.items()}
    if cmd == "validate-local":
        return validate_local()
    if cmd in ("fetch", "fetch-verification", "verify-restore"):
        root = Path(os.environ["RUNNER_TEMP"]) / "ccache-relay"
        if cmd == "fetch":
            require(config["ccache_source"] == "ghcr" or config["publish_enabled"], "snapshots disabled")
            presets = scheduled_presets(os.environ) if config["ccache_source"] == "ghcr" else set()
            subset = parse_preset_filter(args.presets if args.presets is not None else os.environ.get("FETCH_PRESETS"))
            if subset is not None:
                presets &= subset
        else:
            os_presets = {p for p, (_, win) in PRESET_SPECS.items() if win == (os.environ["RUNNER_OS"] == "Windows")}
            if cmd == "verify-restore":
                if args.preset:
                    selected = set(args.preset)
                    require(selected <= os_presets, "preset does not match runner OS")
                    presets = selected
                else:
                    presets = os_presets
                return verify_restored(root, presets, msys2_lockfile=args.msys2_lockfile)
            presets = os_presets
        root.mkdir()
        return fetch_snapshots(Registry(config), presets, root, verify=cmd == "fetch-verification")
    if cmd == "verify-archive":
        verify_archive(args.archive, args.expected_sha256, PRESET_SPECS[args.preset][0], args.destination)
        return dict(verified=True)
    if cmd == "pack-archive" and not args.candidate:
        return pack_archive(args.directory, args.archive, PRESET_SPECS[args.preset][0])
    if cmd == "check-compat":
        return dict(compatible=check_compat(load(args.entry), load(args.identity)))
    if cmd in ("restore", "decide-upload", "pack-archive"):
        env = os.environ
        status = env.get("CHANNEL_STATUS") or "unknown"
        presets = json.loads(env.get("CHANNEL_JSON") or "{}", object_pairs_hook=unique)
        identity = runner_identity()
        preset = identity["preset"]
        entry = presets.get(preset)
        if status == "ok" and not presets:
            status = "unavailable"
        if cmd == "restore":
            require(config["ccache_source"] == "ghcr" and env["GITHUB_ACTIONS"] == "true"
                    and Path(env["GITHUB_WORKSPACE"]).resolve() == Path.cwd(), "expected CI workspace")
            if preset in json.loads(env.get("REJECTED") or "[]"):
                status = "corrupt"
            elif status == "ok" and entry and check_compat(entry, identity) and env.get("RELAY_OK") != "true":
                status = "unavailable"
            archive = Path(env["RUNNER_TEMP"]) / "ccache-input" / ARCHIVE
            result = restore(archive, identity, status, entry, Path.cwd() / ".ccache")
            return dict(result, restore_status=status)
        build = dict(ref=env["GITHUB_REF"], ctest_filter=env["CTEST_FILTER"], identity=identity,
                     cacheable=int(env["CACHEABLE"]), misses=int(env["MISSES"]),
                     measured_zstd_bytes=int(env["ZSTD_BYTES"]))
        # Preparation collects inspection artifacts only. Only the separate
        # manual bootstrap may prove absence and authorize initial publication.
        collect = config["ccache_source"] == "cache"
        allowed = (config["publish_enabled"] and env["GITHUB_REPOSITORY"] == REPO
                   and env.get("PUBLISH_EPOCH") == str(config["publish_epoch"])
                   and env["GITHUB_EVENT_NAME"] == "push" and env["GITHUB_RUN_ATTEMPT"] == "1"
                   and env["RESTORE_CORRUPT"] != "true" and status not in ("unknown", "corrupt")
                   and (valid_build(**build) if collect else decide_upload(
                       current_cpp_hash=env["CPP_HASH"], status=status, entry=entry, **build)))
        if cmd == "decide-upload":
            return dict(should_upload=allowed)
        require(allowed, "ineligible candidate")
        root = Path("ccache-candidate")
        root.mkdir()
        cache = Path(env["CCACHE_DIR"])
        require(cache.resolve() == Path.cwd() / ".ccache", "unexpected candidate cache")
        probe(cache, preset, int(env["GITHUB_RUN_ID"]), verify=False)
        info = pack_archive(cache, root / ARCHIVE, PRESET_SPECS[preset][0], objects_only=True)
        meta = validate_entry(preset, dict(**info, compat=identity, cpp_hash=env["CPP_HASH"],
                              source_sha=env["GITHUB_SHA"], source_run_id=int(env["GITHUB_RUN_ID"]),
                              source_run_number=int(env["GITHUB_RUN_NUMBER"]), run_attempt=1,
                              publish_epoch=config["publish_epoch"]), staged=False)
        (root / "metadata.json").write_text(encode(meta), encoding="utf-8")
        return dict(packed=True)
    current = inspect_channel(load(args.current_manifest)) if args.current_manifest else None
    if cmd == "inspect-channel":
        return current
    if cmd == "build-channel-manifest":
        result = build_channel_manifest(config, current, args.base_digest, load(args.batch))
    else:
        target = load(args.target_manifest) if args.target_manifest else None
        if cmd == "validate-publish-guard":
            validate_publish_guard(config, current, args.live_digest, args.base_digest, args.base_sequence,
                                   load(args.candidate_manifest), args.target_digest, target)
            return dict(publish_allowed=True)
        result = plan_rollback(config, current, args.base_digest, args.target_digest, target)
    args.output.write_text(encode(result), encoding="utf-8")
    return result


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--config", type=Path, default=CONFIG)
    commands = cli.add_subparsers(dest="command", required=True)
    for name in ("read-config", "fetch-verification", "restore",
                 "decide-upload", "validate-local"):
        commands.add_parser(name)
    fetch = commands.add_parser("fetch")
    fetch.add_argument("--presets", default=None)
    vr = commands.add_parser("verify-restore")
    vr.add_argument("--preset", action="append", choices=sorted(PRESET_SPECS))
    vr.add_argument("--msys2-lockfile", type=Path)
    pack = commands.add_parser("pack-archive")
    mode = pack.add_mutually_exclusive_group(required=True)
    mode.add_argument("--candidate", action="store_true")
    mode.add_argument("--preset", choices=PRESET_SPECS)
    pack.add_argument("--directory", type=Path, default=Path(".ccache"))
    verify = commands.add_parser("verify-archive")
    verify.add_argument("--preset", choices=PRESET_SPECS, required=True)
    verify.add_argument("--expected-sha256", required=True)
    verify.add_argument("--destination", type=Path)
    for command in (pack, verify):
        command.add_argument("--archive", type=Path, default=Path(ARCHIVE))
    compat = commands.add_parser("check-compat")
    compat.add_argument("--entry", required=True)
    compat.add_argument("--identity", required=True)
    inspect = commands.add_parser("inspect-channel")
    build = commands.add_parser("build-channel-manifest")
    build.add_argument("--batch", required=True)
    rollback = commands.add_parser("plan-rollback")
    guard = commands.add_parser("validate-publish-guard")
    guard.add_argument("--base-sequence", type=int, required=True)
    guard.add_argument("--live-digest", default="")
    guard.add_argument("--candidate-manifest", required=True)
    for command in (inspect, build, rollback, guard):
        command.add_argument("--current-manifest", required=command in (inspect, rollback))
        if command is not inspect:
            command.add_argument("--base-digest", default="")
        if command in (rollback, guard):
            command.add_argument("--target-digest", required=command is rollback, default="")
            command.add_argument("--target-manifest", required=command is rollback)
        if command in (build, rollback):
            command.add_argument("--output", type=Path, required=True)
    return cli


if __name__ == "__main__":
    args = parser().parse_args()
    try:
        write_outputs(execute(args))
    except ERRORS as exc:
        sys.exit(f"ccache {args.command}: {exc}")
