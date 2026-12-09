#!/usr/bin/env bash
set -euo pipefail
BASE="$(cd "$(dirname "$0")" && pwd)"
PY="$BASE/lib/routing.py"; [[ -f "$PY" ]] || PY="$BASE/agmsg-routing/lib/routing.py"
JOURNAL_LIB="$BASE/lib/send-journal.sh"
[[ -f "$JOURNAL_LIB" ]] || JOURNAL_LIB="$BASE/../../scripts/lib/send-journal.sh"
if [[ -f "$JOURNAL_LIB" ]]; then source "$JOURNAL_LIB" 2>/dev/null || :; fi
ACTION="${1:?Usage: route.sh parse|send|directory|device|unread-summary ...}"; shift
case "$ACTION" in
  parse) exec python3 "$PY" parse "${1:?address required}" ;;
  device) exec python3 "$PY" device ;;
  directory) exec python3 "$PY" directory ;;
  receive|watcher|presence) exec python3 "$PY" "$ACTION" "$@" ;;
  unread-summary)
    team="${1:?team required}"; agent="${2-}"; scripts="$(dirname "$0")"
    [[ -n "$agent" ]] || agent="$team"
    source "$scripts/lib/storage.sh" 2>/dev/null || source "$(dirname "$0")/../lib/storage.sh"
    agmsg_storage_load
    rows="$(storage_list_unread "$team" "$agent" 2>/dev/null || true)"
    python3 -c 'import json,sys; rows=[json.loads(x) for x in sys.stdin if x.strip()]; print(f"unread count: {len(rows)}"); [print("unread: "+str(x.get("title") or x.get("body", "").replace("\n", " ")[:80] or "(untitled)")+" — from "+str(x.get("from","unknown"))) for x in rows]' <<<"$rows"
    ;;
  send)
    addr="${1:?address required}"; from="${2:?from required}"; body="${3:?body required}"; kind="${4:-message}"
    parsed="$(python3 "$PY" parse "$addr")"
    realm="$(python3 -c 'import json,sys;print(json.load(sys.stdin)["realm"])' <<<"$parsed")"
    team="$(python3 -c 'import json,sys;print(json.load(sys.stdin)["team"])' <<<"$parsed")"
    to="$(python3 -c 'import json,sys;print(json.load(sys.stdin)["agent"])' <<<"$parsed")"
    python3 "$PY" validate-kind "$realm" "$kind"
    device="$(python3 "$PY" device)"
    SEND="${AGMSG_SEND_SH:-$(dirname "$0")/send.sh}"
    [[ -x "$SEND" ]] || { echo "agmsg-routing: send.sh not found at $SEND (run from the installed layout)" >&2; exit 2; }
    export AGMSG_SEND_REALM="$realm" AGMSG_SEND_KIND="$kind"
    # This device: the ordinary local store.
    if [[ "$realm" == local || "$realm" == "$device" ]]; then exec "$SEND" "$team" "$from" "$to" "$body" --force; fi
    # Another device or a group: the team must be carried by the hub (fail closed otherwise),
    # and the body names the intended device so the other devices leave it alone.
    python3 "$PY" hub-team "$team" >/dev/null
    head="$(python3 "$PY" header "$realm" "$team" "$to" "$device")"
    "$SEND" "$team" "$from" "$to" "$head"$'\n'"$body" --force >/dev/null
    if [[ "$realm" == team ]]; then
      packet="${TMPDIR:-/tmp}/agmsg-$(date -u +%Y%m%dT%H%M%SZ)-$from-$$.json"
      python3 - "$packet" "$realm" "$team" "$from" "$to" "$kind" "$body" <<'PY'
import datetime,json,os,sys
f,r,t,fr,to,k,b=sys.argv[1:]
stamp=datetime.datetime.now(datetime.timezone.utc)
json.dump({"schema":"agmsg.message.v2","id":stamp.strftime("%Y%m%dT%H%M%SZ")+"-"+fr+"-"+str(os.getpid()),"realm":r,"team":t,"from":fr,"to":to,"kind":k,"reply_to":"","thread":os.environ.get("AGMSG_SEND_THREAD",""),"created_at_utc":stamp.isoformat(),"body":b,"status":"queued"},open(f,"w"))
PY
      "$BASE/adapters/drive.sh" send-packet "$packet" || { rm -f "$packet"; echo "status=partial realm=team team=$team to=$to hub=queued drive=failed"; exit 20; }
      rm -f "$packet"
    fi
    echo "status=queued realm=$realm team=$team to=$to transport=hub origin=$device" ;;
  *)
    LEGACY="$BASE/legacy/route-legacy.sh"
    [[ -x "$LEGACY" ]] || LEGACY="$BASE/agmsg-routing/legacy/route-legacy.sh"
    [[ -x "$LEGACY" ]] || { echo "legacy route unavailable for action: $ACTION" >&2; exit 2; }
    exec "$LEGACY" "$ACTION" "$@" ;;
esac
