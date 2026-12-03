#!/usr/bin/env python3
"""Wait until a swarm run's workstream counts change, then print the new counts and exit.

Run it in the background. Its exit is the signal to sync the tracker again. Read only: it calls
`swarm.mjs status` and nothing else.

Usage: watch.py --run RUN_DIR [--min-gap 90] [--max-wait 1500] [--every 15]
                [--project DIR] [--swarm PATH]

--min-gap   seconds to wait before the first comparison, so the page is not rewritten more often.
--max-wait  seconds after which it exits even with no change, so the page's "last synced" time
            does not go stale during a long build.
"""
import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--project")
    ap.add_argument("--swarm")
    ap.add_argument("--min-gap", type=int, default=90)
    ap.add_argument("--max-wait", type=int, default=1500)
    ap.add_argument("--every", type=int, default=15)
    a = ap.parse_args()

    run = common.run_dir(a.run)
    project = common.project_dir(run, a.project)
    swarm = common.find_swarm(a.swarm)
    if not swarm:
        common.fail("swarm.mjs not found; pass --swarm or set SWARM_MJS", 4)

    def summary():
        d = common.swarm_status(swarm, run, project)
        if not d:
            return None
        return json.dumps({"run": d.get("run", {}).get("status"), "counts": d.get("counts")},
                          sort_keys=True)

    first = summary()
    began = time.time()
    time.sleep(a.min_gap)
    while time.time() - began < a.max_wait:
        now = summary()
        if now and now != first:
            print(json.dumps({"kind": "changed", "status": json.loads(now)}))
            return 0
        time.sleep(a.every)
    print(json.dumps({"kind": "unchanged", "waited_s": round(time.time() - began),
                      "status": json.loads(first) if first else None}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
