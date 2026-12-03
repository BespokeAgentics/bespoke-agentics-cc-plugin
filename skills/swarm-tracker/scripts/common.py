"""Shared helpers for the swarm tracker scripts.

Nothing here writes outside the tracker's work folder, <RUN_DIR>/tracker.
"""
import glob
import json
import os
import re
import subprocess
import sys


def fail(message, code=2):
    print(json.dumps({"kind": "error", "message": message}))
    sys.exit(code)


def run_dir(path):
    """Absolute path of the swarm run directory, checked."""
    p = os.path.abspath(path)
    if not os.path.isdir(p):
        fail("run directory not found: %s" % p)
    return p


def project_dir(run, given=None):
    """The repository the run belongs to. RUN_DIR is <project>/.swarm/<slug>."""
    if given:
        return os.path.abspath(given)
    intake = os.path.join(run, "intake.json")
    if os.path.exists(intake):
        try:
            root = json.load(open(intake)).get("project_root")
            if root and os.path.isdir(root):
                return root
        except ValueError:
            pass
    return os.path.dirname(os.path.dirname(run))


def work_dir(run, given=None):
    p = os.path.abspath(given) if given else os.path.join(run, "tracker")
    os.makedirs(p, exist_ok=True)
    return p


def _version_key(path):
    m = re.search(r"/bespoke-agentics/([^/]+)/skills/", path)
    parts = re.findall(r"\d+", m.group(1)) if m else []
    return [int(x) for x in parts]


def find_swarm(given=None):
    """Path of swarm.mjs: the argument, $SWARM_MJS, the sibling skill, or the newest installed copy."""
    for candidate in (given, os.environ.get("SWARM_MJS")):
        if candidate:
            if os.path.isfile(candidate):
                return os.path.abspath(candidate)
            fail("swarm.mjs not found at %s" % candidate)
    sibling = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__)))), "swarm-orchestrate", "scripts", "swarm.mjs")
    if os.path.isfile(sibling):
        return sibling
    home = os.path.expanduser("~/.claude/plugins")
    found = glob.glob(os.path.join(
        home, "cache/*/bespoke-agentics/*/skills/swarm-orchestrate/scripts/swarm.mjs"))
    found += glob.glob(os.path.join(
        home, "marketplaces/*/skills/swarm-orchestrate/scripts/swarm.mjs"))
    if not found:
        return None
    found.sort(key=_version_key)
    return found[-1]


def swarm_status(swarm, run, project):
    """The parsed `swarm.mjs status` object, or {} when it cannot be read."""
    if not swarm:
        return {}
    try:
        out = subprocess.run(["node", swarm, "--run", run, "status"],
                             capture_output=True, text=True, cwd=project, timeout=60).stdout
        return json.loads(out)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return {}


def read_json(path, default):
    if not os.path.exists(path):
        return default
    try:
        return json.load(open(path))
    except ValueError:
        return default
