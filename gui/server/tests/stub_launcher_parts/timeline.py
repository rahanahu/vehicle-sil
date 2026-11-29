"""Simulated manual and scenario timeline JSON writers for `stub_launcher`."""

from __future__ import annotations

import json
from pathlib import Path

from .common import version


def _variable_entry(entry: str, pname: str, vname: str, parts_by_name: dict[str, dict]) -> tuple[dict, str]:
    pt = parts_by_name.get(pname) or {}
    vmeta = next((v for v in (pt.get("variables") or ()) if v.get("name") == vname), None)
    vtype = vmeta["type"] if vmeta else "real"
    var_obj = {
        "name": entry,
        "participant": pname,
        "type": vtype,
        "causality": vmeta["causality"] if vmeta else "output",
        "unit": vmeta["unit"] if vmeta else "",
        "min": vmeta["min"] if vmeta else None,
        "max": vmeta["max"] if vmeta else None,
        "items": vmeta["items"] if vmeta else [],
        "ecu_step_ms": pt.get("step_ms") or 10,
        "written": False,
        "watched": False,
        "recorded": True,
    }
    return var_obj, vtype


def write_manual_timeline(
    *,
    timeline_file: str | None,
    cfg: str,
    req_dict: dict,
    chk_doc: dict,
    time_step_ms: int,
    recorded_to_ms: int | None,
) -> bool:
    record_entries = list(dict.fromkeys(req_dict.get("record") or ()))
    record_events_on = bool(req_dict.get("record_events"))
    record_can_on = bool(req_dict.get("record_can"))
    if req_dict.get("scenario") or not timeline_file or (
        not record_entries and not record_events_on and not record_can_on
    ):
        return False
    parts_by_name = {pt["name"]: pt for pt in chk_doc.get("participants", [])}
    tl_vars: list[dict] = []
    tl_series: list[dict] = []
    for entry in record_entries:
        if not isinstance(entry, str) or "." not in entry:
            continue
        pname, vname = entry.split(".", 1)
        var_obj, vtype = _variable_entry(entry, pname, vname, parts_by_name)
        tl_vars.append(var_obj)
        if recorded_to_ms is None:
            pts: list[list] = []
            first_ms = None
            last_ms = None
            sample_count = 0
        else:
            end_t = max(0, recorded_to_ms)
            mid_t = end_t // 2
            if vtype == "bool":
                pts = [[0, False], [mid_t, True]] if mid_t > 0 else [[0, True]]
            elif vtype == "enum":
                pts = [[0, 0], [mid_t, 1]] if mid_t > 0 else [[0, 1]]
            else:
                pts = [[0, 10], [mid_t, 42], [end_t, 65]] if end_t > mid_t > 0 else [[0, 42]]
            first_ms = 0
            last_ms = end_t
            sample_count = max(1, (end_t // max(1, time_step_ms)) + 1)
        tl_series.append({
            "variable": entry, "source": "sampled", "encoding": "changes",
            "columns": ["at_ms", "value"], "samples": sample_count,
            "first_ms": first_ms, "last_ms": last_ms,
            "not_applied_from": None, "points": pts,
        })
    tl_doc: dict = {
        "vehicle_sil_timeline": 1,
        "vehicle_sil": version(),
        "stage": "run",
        "file": cfg,
        "variant": req_dict.get("variant"),
        "params": [],
        "time_step_ms": time_step_ms,
        "scenario": None,
        "recorded_to_ms": recorded_to_ms,
        "variables": tl_vars,
        "steps": [],
        "series": tl_series,
        "lines": [],
        "findings": [],
        "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
    }
    if record_events_on:
        ev_list: list[dict] = []
        if recorded_to_ms is not None:
            end_t = max(0, recorded_to_ms)
            ev_list.append({
                "at_ms": 0, "participant": "Engine", "level": "info",
                "text": "J1939 address claimed (0x00)",
            })
            if end_t >= 100:
                ev_list.append({
                    "at_ms": 100, "participant": "Dashboard", "level": "info",
                    "text": "J1939 address claimed (0x17)",
                })
            if end_t >= 300:
                ev_list.append({
                    "at_ms": 300, "participant": "Engine", "level": "warning",
                    "text": "bus disconnected (ecu.connected=false)",
                })
        tl_doc["events"] = ev_list
        tl_doc["limits"]["events_per_participant"] = 2000
        tl_doc["limits"]["events_total"] = 5000
        tl_doc["limits"]["events_dropped"] = []
    if record_can_on:
        can_list: list[dict] = []
        if recorded_to_ms is not None:
            end_t = max(0, recorded_to_ms)
            can_list.append({
                "at_ms": 0, "network": "J1939_CAN", "id": 0x18EEFF00,
                "extended": True, "dlc": 8, "data": "0102030405060708",
            })
            if end_t >= 100:
                can_list.append({
                    "at_ms": 100, "network": "J1939_CAN", "id": 0x0CF00400,
                    "extended": True, "dlc": 8, "data": "0000006009000000",
                })
            if end_t >= 300:
                can_list.append({
                    "at_ms": 300, "network": "J1939_CAN", "id": 0x18EA1700,
                    "extended": True, "dlc": 3, "data": "04F000",
                })
        tl_doc["can_frames"] = can_list
        tl_doc["limits"]["can_frames_per_network"] = 10000
        tl_doc["limits"]["can_frames_total"] = 20000
        tl_doc["limits"]["can_dropped"] = []
    Path(timeline_file).write_text(json.dumps(tl_doc) + "\n", encoding="utf-8")
    return True


def write_scenario_timeline(
    *,
    timeline_file: str,
    cfg: str,
    scenario: str,
    sc_title: str,
    is_fail_sc: bool,
    req_dict: dict,
    chk_doc: dict,
    time_step_ms: int,
) -> None:
    sc_steps = [
        {
            "index": 1, "line": 5, "kind": "set", "text": "set Engine.engine.demand = 50",
            "status": "passed", "start_ms": 0, "at_ms": 0, "end_ms": 0,
            "code": None, "message": None, "lines": [0], "watch": None, "failed": None,
        },
        {
            "index": 2, "line": 7, "kind": "expect", "text": "expect Engine.engine.speed ge 5000",
            "status": "failed" if is_fail_sc else "passed",
            "start_ms": 100, "at_ms": 100, "end_ms": 100,
            "code": "scenario-failed" if is_fail_sc else None,
            "message": (
                "not true at 100 ms: Engine.engine.speed ge 5000, but it was 550 (its sample of 100 ms)"
                if is_fail_sc else None
            ),
            "lines": [],
            "watch": {
                "mode": "at", "from_ms": 100, "to_ms": None,
                "conditions": [{"variable": "Engine.engine.speed", "compare": [{"op": "ge", "value": 5000, "tolerance": None}]}],
            },
            "failed": (
                {
                    "at_ms": 100, "code": "scenario-failed",
                    "conditions": [{"condition": 0, "value": 550, "sample_ms": 100}],
                    "writes": [], "write": None,
                }
                if is_fail_sc else None
            ),
        },
        {
            "index": 3, "line": 9, "kind": "expect", "text": "expect Engine.engine.speed eq 0",
            "status": "not_run" if is_fail_sc else "passed",
            "start_ms": None if is_fail_sc else 500,
            "at_ms": None if is_fail_sc else 500,
            "end_ms": None if is_fail_sc else 500,
            "code": None, "message": None, "lines": [],
            "watch": {
                "mode": "at", "from_ms": None, "to_ms": None,
                "conditions": [{"variable": "Engine.engine.speed", "compare": [{"op": "eq", "value": 0, "tolerance": None}]}],
            },
            "failed": None,
        },
    ]
    tail_ms = (
        req_dict.get("record_after_fail_ms")
        if is_fail_sc
        and isinstance(req_dict.get("record_after_fail_ms"), int)
        and not isinstance(req_dict.get("record_after_fail_ms"), bool)
        and req_dict.get("record_after_fail_ms") > 0
        else 0
    )
    fail_recorded_to = 100 + tail_ms
    speed_points = [[0, 50], [50, 300], [100, 550]]
    if tail_ms > 0:
        mid_t = 100 + max(1, tail_ms // 2)
        speed_points.append([mid_t, 720])
        if fail_recorded_to > mid_t:
            speed_points.append([fail_recorded_to, 890])
    tl_doc: dict = {
        "vehicle_sil_timeline": 1,
        "vehicle_sil": version(),
        "stage": "run",
        "file": cfg,
        "variant": req_dict.get("variant"),
        "params": [],
        "time_step_ms": time_step_ms,
        "scenario": {
            "file": scenario,
            "name": sc_title,
            "status": "failed" if is_fail_sc else "passed",
            "over_at_ms": 101 if is_fail_sc else 1000,
            "recorded_to_ms": fail_recorded_to if is_fail_sc else 1000,
            "end_ms": None,
        },
        "variables": [
            {"name": "Engine.engine.demand", "participant": "Engine", "type": "real", "causality": "input",
             "unit": "%", "min": 0, "max": 100, "items": [], "ecu_step_ms": 10, "written": True, "watched": False},
            {"name": "Engine.engine.speed", "participant": "Engine", "type": "integer", "causality": "output",
             "unit": "rpm", "min": None, "max": None, "items": [], "ecu_step_ms": 10, "written": False, "watched": True},
        ],
        "steps": sc_steps,
        "series": [
            {"variable": "Engine.engine.demand", "source": "written", "encoding": "all",
             "columns": ["at_ms", "value"], "samples": None, "first_ms": None, "last_ms": None,
             "not_applied_from": None, "points": [[0, 50]]},
            {"variable": "Engine.engine.speed", "source": "sampled", "encoding": "changes",
             "columns": ["at_ms", "value"], "samples": 11 + (tail_ms // 10), "first_ms": 0,
             "last_ms": fail_recorded_to if is_fail_sc else 1000,
             "not_applied_from": None, "points": speed_points},
        ],
        "lines": [
            {"variable": "Engine.engine.demand", "kind": "set", "line": 5, "step": 1,
             "from_ms": 0, "to_ms": 0, "base": 50, "base_source": "written", "shape": None,
             "text": "Engine.engine.demand = 50"},
        ],
        "findings": [],
        "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
    }
    rec_to = tl_doc["scenario"]["recorded_to_ms"]
    parts_by_name = {pt["name"]: pt for pt in chk_doc.get("participants", [])}
    tl_vars_by_name = {v["name"]: v for v in tl_doc["variables"]}
    sampled_names = {s["variable"] for s in tl_doc["series"] if s["source"] == "sampled"}
    for entry in dict.fromkeys(req_dict.get("record") or ()):
        if not isinstance(entry, str) or "." not in entry:
            continue
        pname, vname = entry.split(".", 1)
        existing = tl_vars_by_name.get(entry)
        if existing is not None:
            existing["recorded"] = True
            vtype = existing["type"]
        else:
            new_var, vtype = _variable_entry(entry, pname, vname, parts_by_name)
            tl_doc["variables"].append(new_var)
            tl_vars_by_name[entry] = new_var
        if entry not in sampled_names:
            pts = (
                [[0, False], [50, True]] if vtype == "bool"
                else [[0, 0], [50, 1]] if vtype == "enum"
                else [[0, 10], [50, 42], [100, 65]]
            )
            if tail_ms > 0:
                mid_t = 100 + max(1, tail_ms // 2)
                if vtype == "bool":
                    pts.append([mid_t, False])
                elif vtype == "enum":
                    pts.append([mid_t, 0])
                else:
                    pts.append([mid_t, 95])
                    if fail_recorded_to > mid_t:
                        pts.append([fail_recorded_to, 120])
            tl_doc["series"].append({
                "variable": entry, "source": "sampled", "encoding": "changes",
                "columns": ["at_ms", "value"], "samples": 11 + (tail_ms // 10), "first_ms": 0, "last_ms": rec_to,
                "not_applied_from": None, "points": pts,
            })
            sampled_names.add(entry)
    if bool(req_dict.get("record_events")):
        sc_events = [
            {"at_ms": 0, "participant": "Engine", "level": "info", "text": "J1939 address claimed (0x00)"},
            {"at_ms": 0, "participant": "Dashboard", "level": "info", "text": "J1939 address claimed (0x17)"},
            {
                "at_ms": 50, "participant": "Engine", "level": "warning",
                "text": "demand ramp active",
            },
            {
                "at_ms": 100, "participant": "Engine", "level": "error" if is_fail_sc else "info",
                "text": "speed below target" if is_fail_sc else "speed check nominal",
            },
        ]
        if is_fail_sc and tail_ms > 0:
            sc_events.append({
                "at_ms": 100 + max(1, tail_ms // 2),
                "participant": "Dashboard",
                "level": "warning",
                "text": "post-failure recovery check",
            })
        tl_doc["events"] = [ev for ev in sc_events if ev["at_ms"] <= rec_to]
        tl_doc["limits"]["events_per_participant"] = 2000
        tl_doc["limits"]["events_total"] = 5000
        tl_doc["limits"]["events_dropped"] = []
    if bool(req_dict.get("record_can")):
        sc_can = [
            {
                "at_ms": 0, "network": "J1939_CAN", "id": 0x18EEFF00,
                "extended": True, "dlc": 8, "data": "0102030405060708",
            },
            {
                "at_ms": 20, "network": "J1939_CAN", "id": 0x18EA1700,
                "extended": True, "dlc": 3, "data": "04F000",
            },
            {
                "at_ms": 50, "network": "J1939_CAN", "id": 0x0CF00400,
                "extended": True, "dlc": 8, "data": "0000006009000000",
            },
            {
                "at_ms": 100, "network": "J1939_CAN", "id": 0x0CF00400,
                "extended": True, "dlc": 8, "data": "000000581B000000",
            },
        ]
        if is_fail_sc and tail_ms > 0:
            sc_can.append({
                "at_ms": 100 + max(1, tail_ms // 2),
                "network": "J1939_CAN",
                "id": 0x123,
                "extended": False,
                "dlc": 4,
                "data": "DEADBEEF",
            })
        tl_doc["can_frames"] = [fr for fr in sc_can if fr["at_ms"] <= rec_to]
        tl_doc["limits"]["can_frames_per_network"] = 10000
        tl_doc["limits"]["can_frames_total"] = 20000
        tl_doc["limits"]["can_dropped"] = []
    Path(timeline_file).write_text(json.dumps(tl_doc) + "\n", encoding="utf-8")
