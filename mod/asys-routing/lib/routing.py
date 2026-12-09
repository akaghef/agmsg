#!/usr/bin/env python3
"""A-sys agmsg routing: [realm:]team/agent over the shared hub store.

The sender resolves only the realm. A message for another device is written
to the local store of a team that the agmsg hub carries; the receiving device
resolves team/agent itself. No file-based Bridge is involved.
"""
import json, os, pathlib, platform, socket, sys

LAYER = pathlib.Path(os.environ.get("AGMSG_ROUTING_ROOT", pathlib.Path(__file__).resolve().parents[1]))
DEVICES = {"mac": "mac", "win": "win", "windows": "win", "dell": "win", "mini": "mini"}
PHYSICAL = ("mac", "win", "mini")
GROUPS = ("local", "personal", "team")
TEAMS = {"akaghef-system": "a-sys", "system": "a-sys"}
RETIRED = ("retired: Akaghef-Bridge (Syncthing) stopped carrying agent mail on 2026-12-09. "
           "Cross-device mail travels through the agmsg hub; read it with inbox.sh <team> <agent>. "
           "Archived packets: ~/Archive/retired-20261209/Akaghef-Bridge (Mac), "
           "data/70_アーカイブ/20261209_環境整理/Akaghef-Bridge (Windows).")


def live_root():
    env = os.environ.get("AGMSG_LIVE_ROOT")
    if env:
        return pathlib.Path(env)
    # Installed layout: <live>/scripts/agmsg-routing/lib/routing.py
    candidate = LAYER.parent.parent
    if (candidate / "teams").is_dir() or (candidate / "scripts").is_dir():
        return candidate
    return pathlib.Path.home() / ".agents/skills/agmsg"


def teams_dir():
    return pathlib.Path(os.environ.get("AGMSG_TEAMS_DIR") or (live_root() / "teams"))


def parse(raw):
    realm, sep, address = raw.partition(":")
    if not sep:
        realm, address = "local", raw
    if not realm or "/" not in address:
        raise ValueError("address must be [realm:]team/agent")
    team, agent = address.split("/", 1)
    if not team or not agent or "/" in agent:
        raise ValueError("address must contain one team and agent")
    if realm in DEVICES:
        realm = DEVICES[realm]
    elif realm not in GROUPS:
        raise ValueError("unknown realm: " + realm)
    return {"realm": realm, "team": TEAMS.get(team, team), "agent": agent}


def device():
    """This device's realm name: AGMSG_DEVICE, then <live>/device, then the platform."""
    value = os.environ.get("AGMSG_DEVICE", "").strip()
    if not value:
        marker = live_root() / "device"
        if marker.is_file():
            value = marker.read_text().strip()
    if value:
        return DEVICES.get(value, value)
    system = platform.system().lower()
    if os.name == "nt" or system.startswith(("windows", "msys", "mingw", "cygwin")):
        return "win"
    if system == "darwin":
        return "mini" if "mini" in socket.gethostname().lower() else "mac"
    return "unknown"


def load_team(team):
    path = teams_dir() / team / "config.json"
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def hub_endpoint(config):
    binding = (config or {}).get("remote_binding") or {}
    endpoint = binding.get("endpoint")
    return endpoint if isinstance(endpoint, str) and endpoint else None


def hub_teams():
    found = []
    root = teams_dir()
    if not root.is_dir():
        return found
    for entry in sorted(root.iterdir()):
        if hub_endpoint(load_team(entry.name)):
            found.append(entry.name)
    return found


def hub_team(team):
    config = load_team(team)
    endpoint = hub_endpoint(config)
    if not endpoint:
        carried = ", ".join(hub_teams()) or "(none)"
        raise SystemExit(f"agmsg-routing: team '{team}' is not carried across devices by the hub. "
                         f"Teams the hub carries here: {carried}. Address a carried team "
                         f"(for example win:a-sys/<role>) or connect '{team}' with remote.sh first.")
    return {"team": team, "endpoint": endpoint, "members": sorted((config.get("agents") or {}).keys())}


def header(realm, team, agent, origin):
    return f"[to {realm}:{team}/{agent} from {origin}]"


def device_of_project(path):
    p = str(path or "")
    if p.startswith(("/c/", "/C/", "C:\\", "c:\\", "/mnt/c/")):
        return "win"
    if p.startswith("/Users/swingby"):
        return "mini"
    if p.startswith(("/Users/", "/private/", "/tmp/", "/var/")):
        return "mac"
    return "unknown"


def directory():
    """Membership of every local team: team, carrier, role, runtimes, devices (from registrations)."""
    root = teams_dir()
    if not root.is_dir():
        return
    for entry in sorted(root.iterdir()):
        config = load_team(entry.name)
        if not config:
            continue
        carrier = "hub" if hub_endpoint(config) else "local-only"
        agents = config.get("agents") or {}
        if not agents:
            print("\t".join([entry.name, carrier, "-", "-", "-"]))
        for name in sorted(agents):
            regs = (agents[name] or {}).get("registrations") or []
            runtimes = sorted({str(r.get("type", "")) for r in regs if r.get("type")}) or ["-"]
            devices = sorted({device_of_project(r.get("project")) for r in regs}) or ["-"]
            print("\t".join([entry.name, carrier, name, ",".join(runtimes), ",".join(devices)]))


def validate_kind(realm, kind):
    if kind.startswith("request.") and realm not in PHYSICAL:
        raise ValueError("request.* requires one physical device realm")
    if realm in ("personal", "team") and not (kind == "notice" or kind.startswith("notice.")):
        raise ValueError("group realms allow notices only")


def main():
    args = sys.argv[1:]
    if not args:
        raise ValueError("command required")
    op = args.pop(0)
    if op == "parse":
        print(json.dumps(parse(args[0]), indent=2))
    elif op == "validate-kind":
        validate_kind(args[0], args[1])
    elif op == "device":
        print(device())
    elif op == "hub-team":
        print(json.dumps(hub_team(args[0]), ensure_ascii=False))
    elif op == "header":
        print(header(*args[:4]))
    elif op == "directory":
        directory()
    elif op in ("receive", "watcher", "presence"):
        raise ValueError(RETIRED)
    else:
        raise ValueError("unsupported command: " + op)


if __name__ == "__main__":
    try:
        main()
    except SystemExit as e:
        if e.code and not isinstance(e.code, int):
            print(e.code, file=sys.stderr)
            sys.exit(3)
        raise
    except Exception as e:
        print("agmsg-routing: " + str(e), file=sys.stderr)
        sys.exit(2)
