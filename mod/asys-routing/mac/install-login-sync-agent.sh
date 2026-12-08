#!/usr/bin/env bash
# Installs a per-user LaunchAgent that keeps the agmsg sync engine running for
# the given teams on macOS. Run as the target user; no sudo.
#
#   bash install-login-sync-agent.sh [team ...]      (default: akaghef-system)
#
# Why: agmsg starts the engine only when an agent session starts
# (scripts/lib/sync-autostart.sh), so after a reboot or an engine crash nothing
# syncs until some agent opens a session. `remote.sh sync start` is idempotent
# ("already running" under the team lock), so the agent runs it at login and
# every 5 minutes; a dead engine is restarted within that interval.
# AbandonProcessGroup keeps launchd from killing the engine, which detaches
# from the short-lived start command.
# Paths come from $HOME at install time; the plist is generated, never committed.
set -euo pipefail

teams=("$@")
[ "${#teams[@]}" -gt 0 ] || teams=(akaghef-system)

label="org.akaghef.agmsg-sync-engine"
skill="$HOME/.agents/skills/agmsg"
remote="$skill/scripts/remote.sh"
log="$skill/run/login-sync-start.log"
plist="$HOME/Library/LaunchAgents/$label.plist"
[ -f "$remote" ] || { echo "agmsg not installed at $skill" >&2; exit 1; }
mkdir -p "$skill/run" "$HOME/Library/LaunchAgents"

starts=""
native="${AGMSG_SYNC_NATIVE:-0}"
case "$native" in 0|1) ;; *) echo "AGMSG_SYNC_NATIVE must be 0 or 1" >&2; exit 1 ;; esac
for team in "${teams[@]}"; do
  case "$team" in *[!A-Za-z0-9._-]*|"") echo "invalid team name: $team" >&2; exit 1 ;; esac
  starts+="bash '$remote' sync start '$team'; "
done
script="{ export AGMSG_SYNC_INTERVAL=1 AGMSG_SYNC_NATIVE=$native; date; $starts} >> '$log' 2>&1 < /dev/null"

xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
cat > "$plist.tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>-lc</string><string>$(printf '%s' "$script" | xml_escape)</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>300</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
EOF
plutil -lint "$plist.tmp" >/dev/null
mv "$plist.tmp" "$plist"
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "installed: $label teams=${teams[*]}"
