#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DRY=0
[[ "${1:-}" == "--dry-run" ]] && DRY=1
LIVE="${AGMSG_LIVE_ROOT:-$HOME/.agents/skills/agmsg}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP="$LIVE/.akaghef-backup-$STAMP"
CLAUDE="${CLAUDE_SETTINGS:-$HOME/.claude/settings.json}"
CODEX="${CODEX_HOOKS:-$HOME/.codex/hooks.json}"
case "$(uname -s)" in Darwin) PLATFORM=mac ;; MINGW*|MSYS*|CYGWIN*) PLATFORM=win ;; *) PLATFORM=other ;; esac
WATCHER_LABEL="org.akaghef.agmsg-bridge-watcher"
PLIST="$HOME/Library/LaunchAgents/$WATCHER_LABEL.plist"
paths=(scripts/route.sh scripts/adapters/bridge.sh scripts/adapters/drive.sh scripts/agmsg-routing)
echo "mode=$([[ $DRY == 1 ]] && echo dry-run || echo install) platform=$PLATFORM"
echo "live=$LIVE backup=$BACKUP"
printf 'copy: %s\n' "${paths[@]}"
if [[ $PLATFORM == win ]]; then echo "hooks: skipped on Windows (the fork installer manages runtime hooks there)"; else echo "merge hooks: $CLAUDE ; $CODEX (backup each existing file first)"; fi
[[ $PLATFORM != mac ]] || echo "retire Bridge watcher: $PLIST (unload and remove when present)"
[[ $DRY == 1 ]] && exit 0
[[ -d "$LIVE" ]] || { echo "live agmsg install missing: $LIVE" >&2; exit 2; }
mkdir -p "$BACKUP"
for p in "${paths[@]}"; do
  [[ -e "$LIVE/$p" ]] && { mkdir -p "$BACKUP/$(dirname "$p")"; cp -R "$LIVE/$p" "$BACKUP/$p"; }
done
for f in "$CLAUDE" "$CODEX"; do [[ -f "$f" ]] && cp -p "$f" "$BACKUP/$(basename "$(dirname "$f")")-$(basename "$f")"; done
mkdir -p "$LIVE/scripts/adapters" "$LIVE/scripts/agmsg-routing/hooks"
cp "$HERE/route.sh" "$LIVE/scripts/route.sh"
cp "$HERE/adapters/bridge.sh" "$LIVE/scripts/adapters/bridge.sh"
cp "$HERE/adapters/drive.sh" "$LIVE/scripts/adapters/drive.sh"
chmod +x "$LIVE/scripts/route.sh" "$LIVE/scripts/adapters/bridge.sh" "$LIVE/scripts/adapters/drive.sh"
# Replace the layer wholesale: earlier installs left symlinks (legacy/send.sh, teams) and the Bridge watcher here.
rm -rf "$LIVE/scripts/agmsg-routing/lib" "$LIVE/scripts/agmsg-routing/legacy"
rm -f "$LIVE/scripts/agmsg-routing/teams" "$LIVE/scripts/agmsg-routing/watcher.sh" "$LIVE/scripts/agmsg-routing/presence.sh"
cp -R "$HERE/lib" "$LIVE/scripts/agmsg-routing/"
cp -R "$HERE/legacy" "$LIVE/scripts/agmsg-routing/"
cp "$HERE/hooks/session-start.sh" "$LIVE/scripts/agmsg-routing/hooks/session-start.sh"
chmod +x "$LIVE/scripts/agmsg-routing/hooks/session-start.sh" "$LIVE/scripts/agmsg-routing/legacy/route-legacy.sh"
cp "$HERE/team-map.yaml" "$LIVE/scripts/agmsg-routing/team-map.yaml"
if [[ $PLATFORM == mac ]]; then
  # The real LaunchAgent is touched only for the real install; sandboxed installs (tests) set AGMSG_LIVE_ROOT.
  if [[ -z "${AGMSG_LIVE_ROOT:-}" ]] && launchctl print "gui/$(id -u)/$WATCHER_LABEL" >/dev/null 2>&1; then
    launchctl bootout "gui/$(id -u)/$WATCHER_LABEL" >/dev/null 2>&1 || :
    echo "watcher: unloaded $WATCHER_LABEL"
  fi
  if [[ -f "$PLIST" ]]; then cp -p "$PLIST" "$BACKUP/"; rm -f "$PLIST"; echo "watcher: removed $PLIST"; fi
fi
if [[ $PLATFORM != win ]]; then
python3 - "$CLAUDE" "$CODEX" "$LIVE/scripts/agmsg-routing/hooks/session-start.sh" <<'PY'
import json,os,sys
claude,codex,hook=sys.argv[1:]
def update(path,runtime,kind):
 os.makedirs(os.path.dirname(path),exist_ok=True)
 data=json.load(open(path)) if os.path.exists(path) else {}
 hooks=data.setdefault('hooks',{})
 arr=hooks.setdefault('SessionStart',[])
 command=hook+' --runtime '+runtime
 marker='agmsg-routing/hooks/session-start.sh'
 matched=False
 # Update the first routing hook in place and drop repeats left by earlier installs.
 emptied=[]
 for item in arr:
  if 'hooks' not in item: continue
  kept=[]
  for entry in item['hooks']:
   if marker in entry.get('command',''):
    if matched: continue
    entry.update({'command':command,'timeout':10}); matched=True
   kept.append(entry)
  if item['hooks'] and not kept: emptied.append(item)
  item['hooks']=kept
 arr[:]=[item for item in arr if all(item is not e for e in emptied)]
 if not matched:
  item={'hooks':[{'type':'command','command':command,'timeout':10}]}
  if kind=='claude': item['matcher']=''
  arr.append(item)
 with open(path,'w') as f: json.dump(data,f,indent=2); f.write('\n')
update(claude,'claude-code','claude'); update(codex,'codex','codex')
PY
fi
echo "installed routing layer: transport=hub device=$(python3 "$LIVE/scripts/agmsg-routing/lib/routing.py" device)"
