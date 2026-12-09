#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export AGMSG_TEST_TMP="$TMP"
export AGMSG_SEND_JOURNAL="$TMP/send-journal.jsonl"
export AGMSG_STORAGE_PATH="$TMP/sqlite"
export AGMSG_ROUTING_ROOT="$HERE"
unset AGMSG_DEVICE AGMSG_TEAMS_DIR AGMSG_LIVE_ROOT AGMSG_SEND_SH
python3 "$HERE/tests/test_routing.py"
