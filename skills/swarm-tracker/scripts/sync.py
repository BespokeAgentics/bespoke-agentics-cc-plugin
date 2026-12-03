#!/usr/bin/env python3
"""Build the tracker's state document from a swarm run directory.

Reads tasking-plan.json, events.jsonl, final-gate.log and `swarm.mjs status`. Writes
<RUN_DIR>/tracker/state.json, the document saved to the artifact at data/swarm/run/state.
Read only towards the run: it changes nothing the swarm script owns.

Usage: sync.py --run RUN_DIR [--phase TEXT] [--note TEXT] [--groups FILE]
               [--project DIR] [--swarm PATH] [--status-file FILE] [--work DIR] [--feed N]

--phase   overrides the phase shown on the page (for example "Awaiting approval", "Final gate").
--note    one sentence shown beside the phase.
--status-file  a saved `swarm.mjs status` object to use in place of calling the script.
--groups  JSON list of [path-prefix, label] pairs that names the "Area" of a workstream from the
          paths it owns. First match wins. Without it the area is the first two path segments.
"""
import argparse
import collections
import datetime
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common  # noqa: E402

LIMIT = 256 * 1024          # the store's cap for one document
TARGET = 230 * 1024         # stay clear of it

LABEL = {
    "pending": "Waiting", "building": "Building", "checked": "Checks passed",
    "validated": "Validated", "rejected": "Sent back at merge", "merged": "Merged",
    "failed": "Failed", "parked": "Parked", "blocked": "Blocked", "skipped": "Skipped",
}
RUN_PHASE = {"planned": "Planning", "initialized": "Ready to start", "running": "Building",
             "paused": "Paused", "finished": "Finished"}
ENDED = ("merged", "failed", "parked", "blocked", "skipped")


def iso(ms):
    if ms is None:
        return None
    return datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ")


def owned(ws):
    return [p if isinstance(p, str) else p.get("path", "") for p in ws.get("owned_paths", [])]


def group_of(ws, groups):
    paths = owned(ws)
    for prefix, label in groups:
        if any(p.startswith(prefix) for p in paths):
            return label
    if groups:
        return "Other"
    heads = collections.Counter()
    for p in paths:
        parts = [s for s in p.strip("/").split("/") if s]
        if len(parts) >= 3:
            heads["/".join(parts[:2])] += 1
        elif len(parts) == 2:
            heads[parts[0]] += 1
        elif parts:
            heads["Project root"] += 1
    return heads.most_common(1)[0][0] if heads else "Other"


def describe(ev):
    """One plain sentence for an event, or None to leave it out of the feed."""
    k = ev.get("ev")
    if k == "ws_started":
        return "Started building in slot %s" % ev.get("slot", "?")
    if k == "ws_interrupted":
        return "Build was interrupted and will resume"
    if k == "check":
        secs = ev.get("seconds")
        tail = " (%s s)" % round(secs) if isinstance(secs, (int, float)) else ""
        if ev.get("pass"):
            return "Check %s passed%s" % (ev.get("n", ""), tail)
        return "Check %s failed: %s%s" % (ev.get("n", ""), ev.get("kind") or "see detail", tail)
    if k == "verdict":
        return "Validator approved" if ev.get("pass") else "Validator sent it back"
    if k == "rejected":
        return "Sent back at merge: %s" % (ev.get("kind") or "see detail")
    if k == "synced":
        return "Synced with integrated work" + ("" if ev.get("clean") else " (conflicts to resolve)")
    if k == "integrated":
        return "Merged into the integration branch"
    if k == "ws_final":
        return "Ended as %s%s" % (ev.get("status"), (": %s" % ev["kind"]) if ev.get("kind") else "")
    if k == "run_initialized":
        return "Run initialized: integration branch and worktree created"
    if k == "run_started":
        return "Run started"
    if k == "run_paused":
        return "Run paused"
    if k == "run_resumed":
        return "Run resumed"
    if k == "run_finished":
        return "Run finished"
    if k == "flaky_gate":
        return "Gate %s passed on a rerun" % ev.get("gate", "")
    if k == "integrate_started":
        return "Merge started"
    if k == "final_gate":
        return "Final gate ran"
    return None


def read_events(run):
    events = []
    path = os.path.join(run, "events.jsonl")
    if os.path.exists(path):
        for line in open(path, errors="replace"):
            line = line.strip()
            if line:
                try:
                    events.append(json.loads(line))
                except ValueError:
                    pass
    return events


def final_gates(run, events):
    final = {}
    for e in events:
        if e.get("ev") == "final_gate":
            g = e.get("gates") or e.get("results") or {}
            if isinstance(g, dict):
                final = g
            elif isinstance(g, list):
                final = {x.get("id"): x for x in g if isinstance(x, dict)}
    # The final_gate event may carry only the overall result; the per-gate lines are in the log.
    log = os.path.join(run, "final-gate.log")
    if not final and os.path.exists(log):
        for line in open(log, errors="replace"):
            m = re.match(r"^\$ .*\[(G-[\w-]+)\] exit (\d+) in ([\d.]+)s", line)
            if m:
                final[m.group(1)] = {"exit": int(m.group(2)), "seconds": float(m.group(3))}
    return final


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--project")
    ap.add_argument("--swarm")
    ap.add_argument("--status-file")
    ap.add_argument("--work")
    ap.add_argument("--groups")
    ap.add_argument("--phase")
    ap.add_argument("--note", default="")
    ap.add_argument("--feed", type=int, default=30)
    a = ap.parse_args()

    run = common.run_dir(a.run)
    project = common.project_dir(run, a.project)
    work = common.work_dir(run, a.work)
    out = os.path.join(work, "state.json")

    plan_path = os.path.join(run, "tasking-plan.json")
    if not os.path.exists(plan_path):
        common.fail("no tasking-plan.json in %s yet; the tracker starts after the plan check "
                    "(swarm-orchestrate Phase 3)" % run, 1)
    plan = json.load(open(plan_path))
    comp = plan.get("computed", {})
    sched = comp.get("schedule", {})
    k = sched.get("chosen_k")
    row = next((r for r in sched.get("table", []) if r.get("k") == k), {})
    timeline = {t["ws"]: t for t in sched.get("timeline", [])}
    groups = common.read_json(a.groups, []) if a.groups else []

    events = read_events(run)
    if a.status_file:
        st = common.read_json(a.status_file, {})
    else:
        st = common.swarm_status(common.find_swarm(a.swarm), run, project)
    status = {w["id"]: w for w in st.get("workstreams", [])}

    run_started = next((e["t"] for e in events if e.get("ev") == "run_started"), None)
    run_finished = None
    for e in events:
        if e.get("ev") == "run_finished":
            run_finished = e["t"]
        if e.get("ev") in ("run_resumed", "run_started") and run_finished and e["t"] > run_finished:
            run_finished = None
    now_ms = int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)

    def minutes(ms):
        if ms is None or run_started is None:
            return None
        return round((ms - run_started) / 60000, 1)

    level_of = {}
    for i, lv in enumerate(comp.get("levels", [])):
        for w in lv:
            level_of[w] = i

    crit = set(comp.get("critical_path", {}).get("workstreams", []))
    rows = []
    for n, ws in enumerate(plan.get("workstreams", [])):
        wid = ws["id"]
        mine = [e for e in events if e.get("ws") == wid]
        started = next((e["t"] for e in mine if e.get("ev") == "ws_started"), None)
        s = status.get(wid, {}).get("status", "pending")
        done = None
        for e in mine:
            if e.get("ev") in ("integrated", "ws_final"):
                done = e["t"]
        if s not in ENDED:
            done = None
        checks = [e for e in mine if e.get("ev") == "check"]
        last = None
        for e in reversed(mine):
            last = describe(e)
            if last:
                break
        tl = timeline.get(wid, {})
        tier = comp.get("tiers", {}).get(wid, {}).get("build", {})
        est = comp.get("estimates", {}).get(wid, {})
        order = re.findall(r"\d+", wid)
        rows.append({
            "id": wid,
            "order": int(order[-1]) if order else n,
            "title": ws.get("title", wid),
            "level": level_of.get(wid, 0),
            "group": group_of(ws, groups),
            "size": ws.get("size"),
            "model": tier.get("model", ""),
            "status": s,
            "status_label": LABEL.get(s, s),
            "planned_start_min": tl.get("start"),
            "planned_end_min": tl.get("merged", tl.get("end")),
            "planned_min": est.get("p50"),
            "start_min": minutes(started),
            "end_min": minutes(done),
            "actual_min": (round((done - started) / 60000, 1) if started and done else None),
            "checks": len(checks),
            "checks_failed": len([c for c in checks if not c.get("pass")]),
            "note": last or "",
            "deps": comp.get("deps_effective", {}).get(wid, []),
            "critical": wid in crit,
            "planned_slot": tl.get("slot"),
            "slot": next((e.get("slot") for e in mine if e.get("ev") == "ws_started"), None),
            "planned_p90_min": est.get("p90"),
            "risk": ws.get("risk"),
            "goal": ws.get("goal", ""),
        })

    feed = []
    for e in events:
        text = describe(e)
        if text:
            feed.append({"n": len(feed) + 1, "at": iso(e.get("t")), "ws": e.get("ws") or "Run",
                         "text": text})
    feed = feed[-a.feed:]
    feed.reverse()

    final = final_gates(run, events)
    base = comp.get("baseline", {})
    gates = []
    for g in plan.get("gates", {}).get("catalog", []):
        f = final.get(g["id"], {})
        b = base.get(g["id"], {})
        if f:
            result = "Passed" if f.get("pass", f.get("exit") == 0) else "Failed"
        else:
            result = "Not run yet"
        gates.append({"id": g["id"], "command": g.get("cmd", ""),
                      "baseline_s": b.get("seconds"),
                      "baseline": ("Passed" if b.get("exit") == 0 else "Failed") if b else "Not timed",
                      "final": result, "final_s": f.get("seconds")})

    meta = plan.get("run", {})
    phase = a.phase or RUN_PHASE.get(st.get("run", {}).get("status"), "Planning")
    doc = {
        "slug": meta.get("slug", os.path.basename(run)),
        "phase": phase,
        "phase_note": a.note,
        "agents": k,
        "workstream_count": len(rows),
        "budget_min": meta.get("budget_minutes"),
        "predicted_p50_min": row.get("wall_p50"),
        "predicted_pessimistic_min": row.get("wall_p90"),
        "sequential_min": sched.get("sequential_p50"),
        "critical_path_min": comp.get("critical_path", {}).get("p50"),
        "estimate_label": comp.get("calibration", {}).get("label", "uncalibrated estimate"),
        "started_at": iso(run_started),
        "ended_at": iso(run_finished),
        "elapsed_min": minutes(run_finished) if run_finished else None,
        "updated_at": iso(now_ms),
        "base_commit": (meta.get("base_sha") or "")[:7],
        "branch": meta.get("integration_branch", ""),
        "workstreams": rows,
        "gates": gates,
        "events": feed,
        "screenshots": common.read_json(os.path.join(work, "screenshots.json"), []),
    }

    def size():
        return len(json.dumps(doc, indent=1).encode())

    trimmed = []
    if size() > TARGET:
        doc["events"] = doc["events"][:10]
        trimmed.append("event feed cut to 10 rows")
    if size() > TARGET:
        for r in doc["workstreams"]:
            r["goal"] = ""
        trimmed.append("workstream goals dropped")
    json.dump(doc, open(out, "w"), indent=1)
    counts = {}
    for r in rows:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    result = {"kind": "ok", "out": out, "phase": phase, "counts": counts,
              "screenshots": len(doc["screenshots"]), "bytes": os.path.getsize(out)}
    if trimmed:
        result["trimmed"] = trimmed
    if os.path.getsize(out) > LIMIT:
        result["kind"] = "too_large"
        result["message"] = ("state.json is over the store's 256 KB cap for one document; "
                             "drop pictures from screenshots.json or lower --feed")
    print(json.dumps(result))
    return 0 if result["kind"] == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
