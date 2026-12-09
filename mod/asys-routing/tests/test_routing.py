import json, os, pathlib, subprocess, tempfile, unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
CLI = ROOT / "lib/routing.py"
TMP = pathlib.Path(os.environ.get("AGMSG_TEST_TMP") or tempfile.mkdtemp())


def run(*args, ok=True, env=None):
    p = subprocess.run(["python3", str(CLI), *map(str, args)], text=True, capture_output=True, env=env)
    if ok and p.returncode: raise AssertionError(p.stderr)
    if not ok and p.returncode == 0: raise AssertionError("expected failure")
    return p


def write_team(root, name, hub=True, agents=None):
    cfg = {"name": name, "agents": agents or {}, "team_id": "t-" + name}
    if hub: cfg["remote_binding"] = {"endpoint": "https://hub.example.test:8443", "cipher_profile": "age-v1"}
    (root / name).mkdir(parents=True, exist_ok=True)
    (root / name / "config.json").write_text(json.dumps(cfg))


def fixture_teams(base):
    teams = base / "teams"
    write_team(teams, "a-sys", agents={
        "director": {"registrations": [{"type": "claude-code", "project": "/Users/akaghef/dev/Akaghef-System"},
                                       {"type": "codex", "project": "/c/Users/Akaghef/dev/Akaghef-System"}]},
        "secretary": {"registrations": [{"type": "claude-code", "project": "/Users/akaghef/dev/M3E"}]}})
    write_team(teams, "math", agents={"solver": {"registrations": [{"type": "codex", "project": "C:\\Users\\Akaghef\\dev\\math"}]}})
    write_team(teams, "m3e", hub=False, agents={"worker": {"registrations": []}})
    return teams


class Routing(unittest.TestCase):
    def test_addresses(self):
        self.assertIn('"realm": "local"', run("parse", "m3e/worker").stdout)
        self.assertIn('"realm": "win"', run("parse", "dell:system/director").stdout)
        self.assertIn('"team": "a-sys"', run("parse", "personal:akaghef-system/secretary").stdout)
        self.assertIn('"team": "a-sys"', run("parse", "local:system/worker").stdout)
        run("parse", "wat:team/agent", ok=False); run("parse", "bad", ok=False)

    def test_request_group_rejected(self):
        run("validate-kind", "personal", "request.work", ok=False)
        run("validate-kind", "team", "notice", ok=True)
        run("validate-kind", "win", "request.work", ok=True)

    def test_device_resolution(self):
        env = os.environ.copy(); env["AGMSG_DEVICE"] = "dell"
        self.assertEqual(run("device", env=env).stdout.strip(), "win")
        live = TMP / "device-live"; live.mkdir(exist_ok=True); (live / "device").write_text("mini\n")
        env = os.environ.copy(); env.pop("AGMSG_DEVICE", None); env["AGMSG_LIVE_ROOT"] = str(live)
        self.assertEqual(run("device", env=env).stdout.strip(), "mini")
        env.pop("AGMSG_LIVE_ROOT"); env["AGMSG_LIVE_ROOT"] = str(TMP / "no-such-live")
        self.assertIn(run("device", env=env).stdout.strip(), {"mac", "win", "mini"})

    def test_hub_team_gate_and_directory(self):
        teams = fixture_teams(TMP / "fx1")
        env = os.environ.copy(); env["AGMSG_TEAMS_DIR"] = str(teams)
        data = json.loads(run("hub-team", "a-sys", env=env).stdout)
        self.assertEqual(data["endpoint"], "https://hub.example.test:8443"); self.assertIn("director", data["members"])
        p = run("hub-team", "engineering", ok=False, env=env)
        self.assertEqual(p.returncode, 3); self.assertIn("a-sys", p.stderr); self.assertIn("math", p.stderr); self.assertNotIn("m3e", p.stderr.split("carries here:")[1])
        p = run("hub-team", "m3e", ok=False, env=env); self.assertIn("not carried", p.stderr)
        rows = [l.split("\t") for l in run("directory", env=env).stdout.splitlines()]
        director = next(r for r in rows if r[2] == "director")
        self.assertEqual(director[:2], ["a-sys", "hub"]); self.assertEqual(director[3], "claude-code,codex"); self.assertEqual(director[4], "mac,win")
        self.assertEqual(next(r for r in rows if r[2] == "solver")[4], "win")
        self.assertEqual(next(r for r in rows if r[0] == "m3e")[1], "local-only")
        self.assertEqual(run("header", "win", "a-sys", "director", "mac").stdout.strip(), "[to win:a-sys/director from mac]")

    def test_bridge_commands_are_retired(self):
        for cmd in ("receive", "watcher", "presence"):
            p = run(cmd, "list", ok=False); self.assertEqual(p.returncode, 2); self.assertIn("retired", p.stderr)
        p = subprocess.run(["bash", str(ROOT / "adapters/bridge.sh"), "inbox", "mac"], text=True, capture_output=True)
        self.assertEqual(p.returncode, 2); self.assertIn("retired", p.stderr)

    def test_install_then_send_over_hub(self):
        base = TMP / "install-test"; base.mkdir(); home = base / "home"; live = base / "live"
        (live / "scripts/adapters").mkdir(parents=True); (live / "scripts/route.sh").write_text("old route\n")
        (live / "scripts/agmsg-routing/legacy").mkdir(parents=True)
        (live / "scripts/agmsg-routing/watcher.sh").write_text("old watcher\n")
        (live / "scripts/agmsg-routing/legacy/send.sh").symlink_to("../../send.sh")
        capture = base / "send-capture"
        fake_send = live / "scripts/send.sh"
        fake_send.write_text('#!/usr/bin/env bash\nset -e\nmkdir -p "$AGMSG_TEST_CAPTURE"\nprintf "%s\\n" "$1" "$2" "$3" "${5:-}" > "$AGMSG_TEST_CAPTURE/args"\nprintf "%s" "$4" > "$AGMSG_TEST_CAPTURE/body"\nenv | grep "^AGMSG_SEND_" | sort > "$AGMSG_TEST_CAPTURE/env"\necho "Sent to $3 in team $1"\n')
        fake_send.chmod(0o755)
        plist = home / "Library/LaunchAgents/org.akaghef.agmsg-bridge-watcher.plist"; plist.parent.mkdir(parents=True); plist.write_text("<plist/>\n")
        stale = {"matcher": "", "hooks": [{"type": "command", "command": str(live / "scripts/agmsg-routing/hooks/session-start.sh") + " --runtime claude-code", "timeout": 5}]}
        other = {"matcher": "", "hooks": [{"type": "command", "command": "other-hook"}]}
        claude = base / "claude/settings.json"; claude.parent.mkdir(); claude.write_text(json.dumps({"preserved": True, "hooks": {"SessionStart": [stale, other, stale]}}))
        codex = base / "codex/hooks.json"; codex.parent.mkdir(); codex.write_text(json.dumps({"preserved": True, "hooks": {"SessionStart": []}}))
        env = os.environ.copy(); env.update({"HOME": str(home), "AGMSG_LIVE_ROOT": str(live), "CLAUDE_SETTINGS": str(claude), "CODEX_HOOKS": str(codex)})
        p = subprocess.run(["bash", str(ROOT / "install.sh")], text=True, capture_output=True, env=env)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertNotIn("seeded=", p.stdout); self.assertNotIn("launchctl bootstrap", p.stdout); self.assertIn("transport=hub", p.stdout)
        self.assertFalse(plist.exists()); self.assertFalse((live / "scripts/agmsg-routing/watcher.sh").exists())
        self.assertFalse((live / "scripts/agmsg-routing/legacy/send.sh").exists())
        backups = list(live.glob(".akaghef-backup-*")); self.assertEqual(len(backups), 1)
        self.assertTrue((backups[0] / "org.akaghef.agmsg-bridge-watcher.plist").exists())
        for file, runtime in ((claude, "claude-code"), (codex, "codex")):
            data = json.loads(file.read_text()); self.assertTrue(data["preserved"])
            routing = [h for e in data["hooks"]["SessionStart"] for h in e["hooks"] if "agmsg-routing/hooks/session-start.sh" in h["command"]]
            self.assertEqual(len(routing), 1); self.assertIn(runtime, routing[0]["command"]); self.assertEqual(routing[0]["timeout"], 10)
        self.assertIn("other-hook", claude.read_text())
        route = live / "scripts/route.sh"
        teams = fixture_teams(base)
        senv = env.copy(); senv.update({"AGMSG_TEAMS_DIR": str(teams), "AGMSG_DEVICE": "mac", "AGMSG_TEST_CAPTURE": str(capture)})
        def send(*args, ok=True):
            r = subprocess.run(["bash", str(route), "send", *args], text=True, capture_output=True, env=senv)
            if ok: self.assertEqual(r.returncode, 0, r.stderr)
            else: self.assertNotEqual(r.returncode, 0)
            return r
        r = send("win:a-sys/director", "secretary", "hello\nsecond line")
        self.assertIn("transport=hub", r.stdout); self.assertIn("realm=win", r.stdout)
        self.assertEqual((capture / "args").read_text().splitlines(), ["a-sys", "secretary", "director", "--force"])
        self.assertEqual((capture / "body").read_text(), "[to win:a-sys/director from mac]\nhello\nsecond line")
        self.assertIn("AGMSG_SEND_REALM=win", (capture / "env").read_text()); self.assertIn("AGMSG_SEND_KIND=message", (capture / "env").read_text())
        send("win:akaghef-system/director", "secretary", "alias", "request.work")
        self.assertEqual((capture / "args").read_text().splitlines()[0], "a-sys"); self.assertIn("AGMSG_SEND_KIND=request.work", (capture / "env").read_text())
        (capture / "args").unlink()
        r = send("win:engineering/director", "secretary", "dead letter", ok=False)
        self.assertEqual(r.returncode, 3); self.assertIn("not carried", r.stderr); self.assertIn("a-sys", r.stderr); self.assertFalse((capture / "args").exists())
        send("a-sys/director", "secretary", "local body")
        self.assertEqual((capture / "body").read_text(), "local body"); self.assertIn("AGMSG_SEND_REALM=local", (capture / "env").read_text())
        send("mac:a-sys/director", "secretary", "same device")
        self.assertEqual((capture / "body").read_text(), "same device")
        send("personal:a-sys/all", "secretary", "req", "request.work", ok=False)
        r = send("personal:a-sys/all", "secretary", "notice body", "notice")
        self.assertEqual((capture / "body").read_text(), "[to personal:a-sys/all from mac]\nnotice body")
        r = subprocess.run(["bash", str(route), "receive", "list"], text=True, capture_output=True, env=senv)
        self.assertEqual(r.returncode, 2); self.assertIn("retired", r.stderr)
        r = subprocess.run(["bash", str(route), "inbox", "personal:akaghef-system/mac"], text=True, capture_output=True, env=senv)
        self.assertEqual(r.returncode, 2); self.assertIn("retired", r.stderr)
        self.assertEqual(subprocess.run(["bash", str(route), "device"], text=True, capture_output=True, env=senv).stdout.strip(), "mac")
        hook_script = live / "scripts/agmsg-routing/hooks/session-start.sh"; cwd = base / "unmapped"; cwd.mkdir()
        hook_env = senv.copy(); hook_env.pop("AGMSG_AGENT_ID", None)
        hook_result = subprocess.run(["bash", str(hook_script), "--runtime", "codex"], cwd=cwd, env=hook_env, text=True, capture_output=True, check=True)
        self.assertEqual(hook_result.stdout, "")
        self.assertFalse(list(home.rglob("presence")))
        storage = live / "scripts/lib/storage.sh"; storage.parent.mkdir(parents=True, exist_ok=True)
        storage.write_text('agmsg_storage_load(){ :; }\nstorage_list_unread(){ printf "%s|%s" "$1" "$2" > "$AGMSG_TEST_STORAGE_CAPTURE"; }\n')
        cap = base / "storage-args.txt"; hook_env["AGMSG_TEST_STORAGE_CAPTURE"] = str(cap)
        summary = subprocess.run(["bash", str(route), "unread-summary", "triage", ""], cwd=cwd, env=hook_env, text=True, capture_output=True)
        self.assertEqual(summary.returncode, 0, summary.stderr); self.assertEqual(cap.read_text(), "triage|triage")

    def test_install_on_windows_skips_hooks(self):
        base = TMP / "win-install"; base.mkdir(); live = base / "live"; (live / "scripts").mkdir(parents=True)
        fake_bin = base / "bin"; fake_bin.mkdir(); (fake_bin / "uname").write_text("#!/usr/bin/env bash\necho MINGW64_NT-10.0\n"); (fake_bin / "uname").chmod(0o755)
        claude = base / "claude/settings.json"
        env = os.environ.copy(); env.update({"HOME": str(base / "home"), "AGMSG_LIVE_ROOT": str(live), "CLAUDE_SETTINGS": str(claude), "CODEX_HOOKS": str(base / "codex/hooks.json"), "PATH": str(fake_bin) + os.pathsep + env["PATH"]})
        p = subprocess.run(["bash", str(ROOT / "install.sh")], text=True, capture_output=True, env=env)
        self.assertEqual(p.returncode, 0, p.stderr); self.assertIn("platform=win", p.stdout); self.assertIn("hooks: skipped", p.stdout)
        self.assertFalse(claude.exists()); self.assertTrue((live / "scripts/route.sh").exists()); self.assertTrue((live / "scripts/agmsg-routing/lib/routing.py").exists())


if __name__ == "__main__": unittest.main(verbosity=2)
