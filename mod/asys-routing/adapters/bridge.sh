#!/usr/bin/env bash
# Akaghef-Bridge (Syncthing) stopped carrying agent mail on 2026-12-09.
# Callers that still reach this adapter fail closed instead of writing a dead letter.
echo "agmsg bridge: retired. Cross-device mail travels through the agmsg hub: route.sh send <mac|win|mini>:<team>/<role> <from> <body>. Archived packets: ~/Archive/retired-20261209/Akaghef-Bridge (Mac), data/70_アーカイブ/20261209_環境整理/Akaghef-Bridge (Windows)." >&2
exit 2
