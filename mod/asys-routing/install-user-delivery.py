#!/usr/bin/env python3
"""Install agmsg's turn hook in the native CLI user settings."""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import tempfile


STOP_HOOK = 'bash "$HOME/.agents/skills/agmsg/scripts/check-inbox.sh"'
MAC_AGMSG = re.compile(r"""(?:^|[\s'"])/Users/[^/]+/\.agents/skills/agmsg/scripts/.*\.sh""")


def filter_hooks(data, matches):
    for event, groups in list(data.get("hooks", {}).items()):
        kept = []
        for group in groups:
            entries = group.get("hooks", [])
            remaining = [entry for entry in entries if not matches(event, entry)]
            if remaining == entries:
                kept.append(group)
            elif remaining:
                kept.append({**group, "hooks": remaining})
        if kept != groups:
            if kept:
                data["hooks"][event] = kept
            else:
                del data["hooks"][event]


def install_stop(data, runtime):
    command = f"{STOP_HOOK} {runtime} ."
    entry = {"type": "command", "command": command, "timeout": 60}
    if runtime == "codex":
        # Windows PowerShell strips double quotes from native command arguments.
        # Let Bash expand ~ as a single word so paths with spaces still work.
        bash_command = "exec bash ~/.agents/skills/agmsg/scripts/check-inbox.sh codex ."
        entry["commandWindows"] = (
            "$b=$env:GIT_BASH; if (-not $b) { $b=$env:AGMSG_BASH }; "
            "if (-not $b) { $b='C:\\Program Files\\Git\\bin\\bash.exe' }; "
            f"& $b -c '{bash_command}'"
        )
    filter_hooks(data, lambda event, hook: event == "Stop" and hook.get("command") == command)
    data.setdefault("hooks", {}).setdefault("Stop", []).append({"hooks": [entry]})


def remove_stale_mac_hooks(data):
    filter_hooks(data, lambda _, hook: bool(MAC_AGMSG.search(hook.get("command", ""))))


def update(path, edit, apply):
    original = path.read_bytes() if path.is_file() else None
    data = json.loads(original.decode("utf-8-sig")) if original is not None else {}
    before = json.dumps(data)
    edit(data)
    if json.dumps(data) == before:
        print(f"unchanged: {path}")
        return
    if not apply:
        print(f"would update: {path}")
        return

    path.parent.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    backup = path.with_name(f"{path.name}.agmsg-{stamp}.bak")
    if original is not None:
        shutil.copy2(path, backup)
        if backup.read_bytes() != original:
            raise RuntimeError(f"Settings changed during backup: {path}")
        print(f"backup: {backup}")
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as pending:
        pending.write((json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
    if original is not None:
        shutil.copymode(path, pending.name)
    if (path.read_bytes() if path.is_file() else None) != original:
        raise RuntimeError(f"Settings changed before replacement: {path}")
    os.replace(pending.name, path)
    print(f"updated: {path}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="write settings after backing up originals")
    parser.add_argument("--project", type=Path, action="append", default=[],
                        help="Windows project containing old Mac agmsg hooks")
    args = parser.parse_args()
    home = Path.home()
    script = home / ".agents/skills/agmsg/scripts/check-inbox.sh"
    if not script.is_file():
        parser.error(f"agmsg is not installed at {script}")
    if args.project and os.name != "nt":
        parser.error("--project is for removing stale Mac hooks on Windows")

    user_settings = {
        "claude-code": Path(os.environ.get("CLAUDE_CONFIG_DIR", home / ".claude")) / "settings.json",
        "codex": Path(os.environ.get("CODEX_HOME", home / ".codex")) / "hooks.json",
    }
    for runtime, path in user_settings.items():
        update(path, lambda data: install_stop(data, runtime), args.apply)
    for project in args.project:
        for relative in (".claude/settings.json", ".claude/settings.local.json", ".codex/hooks.json"):
            path = project / relative
            if path.is_file():
                update(path, remove_stale_mac_hooks, args.apply)


if __name__ == "__main__":
    main()
