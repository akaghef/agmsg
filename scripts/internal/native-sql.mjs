// SQL follows the existing SQLite storage, sync and roster driver contracts.
export const sqliteSQL = {
  schema: `
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  type       TEXT NOT NULL,
  id         TEXT NOT NULL,
  team       TEXT,
  from_agent TEXT,
  to_agent   TEXT,
  body       TEXT,
  msg_id     TEXT,
  agent      TEXT,
  at         TEXT NOT NULL,
  -- The rowid of this event's copy in the legacy messages table, when one
  -- was written. That table is a read interface other software still opens,
  -- so every message is written to both; this column is what lets a reader
  -- tell that the two rows are one message. Without it the UNION queries
  -- below list the same message twice, because the two tables number their
  -- rows in different spaces (UUID vs rowid) and nothing connects them.
  -- (#689. No backticks in here: this SQL sits inside a double-quoted shell
  -- string, where they are command substitution, not quoting.)
  legacy_id  INTEGER
);
CREATE INDEX IF NOT EXISTS events_sent ON events(type, team, to_agent, seq);
CREATE INDEX IF NOT EXISTS events_read ON events(type, team, agent, msg_id);
CREATE TABLE IF NOT EXISTS read_cursors (
  team TEXT NOT NULL,
  agent TEXT NOT NULL,
  local_position INTEGER NOT NULL DEFAULT 0 CHECK(local_position >= 0),
  PRIMARY KEY(team, agent)
);
CREATE TABLE IF NOT EXISTS storage_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Legacy store (read-only here). Created so the UNION queries always parse
-- even on a brand-new install with no pre-event-log data.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team TEXT NOT NULL,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  read_at TEXT
);
-- Phase-3 adoption is intentionally storm-proof. Everything that existed
-- before the cursor model is treated as already delivered. Legacy rows get
-- an exact audit marker without mutating read_at; event-log recipients start
-- at the current global high-water. Fresh stores have no rows, so they start
-- naturally at cursor zero.
INSERT INTO events(type,id,team,agent,msg_id,at)
  SELECT 'message_read',
         'read-cursor-v1:' || m.team || ':' || m.to_agent || ':' || m.id,
         m.team,m.to_agent,CAST(m.id AS TEXT),
         strftime('%Y-%m-%dT%H:%M:%SZ','now')
    FROM messages m
   WHERE NOT EXISTS(SELECT 1 FROM storage_metadata
                     WHERE key='read_cursor_v1')
     AND NOT EXISTS(SELECT 1 FROM events r
                     WHERE r.type='message_read' AND r.team=m.team
                       AND r.agent=m.to_agent
                       AND r.msg_id=CAST(m.id AS TEXT));
INSERT INTO read_cursors(team,agent,local_position)
  SELECT recipients.team,recipients.agent,
         COALESCE((SELECT seq FROM sqlite_sequence WHERE name='events'),0)
    FROM (
      SELECT team,to_agent AS agent FROM events
       WHERE type='message_sent' AND team IS NOT NULL AND to_agent IS NOT NULL
      UNION
      SELECT team,to_agent AS agent FROM messages
    ) recipients
   WHERE NOT EXISTS(SELECT 1 FROM storage_metadata
                     WHERE key='read_cursor_v1')
  ON CONFLICT(team,agent) DO UPDATE SET local_position=MAX(
    read_cursors.local_position,excluded.local_position);
INSERT OR IGNORE INTO storage_metadata(key,value)
  VALUES('read_cursor_v1','1');
`,
  syncSchema: `
CREATE TABLE IF NOT EXISTS sync_store_metadata (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  generation TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS sync_bindings (
  local_team TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  remote_team_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  driver_generation TEXT NOT NULL,
  push_cursor INTEGER NOT NULL DEFAULT 0,
  transport_cursor TEXT NOT NULL DEFAULT '0',
  PRIMARY KEY(local_team,server_instance_id,remote_team_id,
              protocol_version,driver_generation)
);
CREATE TABLE IF NOT EXISTS sync_messages (
  local_team TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  remote_team_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  driver_generation TEXT NOT NULL,
  local_position INTEGER NOT NULL,
  local_id TEXT NOT NULL,
  wire_id TEXT NOT NULL,
  envelope_v INTEGER NOT NULL,
  cipher TEXT NOT NULL,
  key_id TEXT,
  blob TEXT NOT NULL,
  server_seq TEXT,
  direction TEXT NOT NULL CHECK(direction IN ('push','pull')),
  PRIMARY KEY(local_team,server_instance_id,remote_team_id,
              protocol_version,driver_generation,local_position),
  UNIQUE(server_instance_id,remote_team_id,protocol_version,wire_id)
);
CREATE TABLE IF NOT EXISTS sync_quarantine (
  local_team TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  remote_team_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  driver_generation TEXT NOT NULL,
  server_seq TEXT NOT NULL,
  wire_id TEXT NOT NULL,
  server_received_at TEXT NOT NULL,
  envelope_v INTEGER NOT NULL,
  cipher TEXT NOT NULL,
  key_id TEXT,
  blob TEXT NOT NULL,
  status TEXT NOT NULL,
  policy_revision TEXT,
  local_security_revision TEXT,
  reason TEXT,
  PRIMARY KEY(server_instance_id,remote_team_id,protocol_version,wire_id),
  UNIQUE(server_instance_id,remote_team_id,protocol_version,server_seq)
);
CREATE TABLE IF NOT EXISTS sync_conflicts (
  conflict_id INTEGER PRIMARY KEY AUTOINCREMENT,
  local_team TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  remote_team_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  driver_generation TEXT NOT NULL,
  server_seq TEXT NOT NULL,
  wire_id TEXT NOT NULL,
  envelope_v INTEGER NOT NULL,
  cipher TEXT NOT NULL,
  key_id TEXT,
  blob TEXT NOT NULL,
  reason TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  UNIQUE(server_instance_id,remote_team_id,protocol_version,
         server_seq,wire_id,reason)
);
CREATE TABLE IF NOT EXISTS sync_resync_audits (
  local_team TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  remote_team_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  driver_generation TEXT NOT NULL,
  expected_transport_cursor TEXT NOT NULL,
  accepted_floor TEXT NOT NULL,
  gap_start TEXT NOT NULL,
  gap_end TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason='retention-gap-accepted'),
  accepted_at TEXT NOT NULL,
  PRIMARY KEY(local_team,server_instance_id,remote_team_id,
              protocol_version,driver_generation,accepted_floor)
);
CREATE TABLE IF NOT EXISTS sync_read_members (
  local_team TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  remote_team_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  driver_generation TEXT NOT NULL,
  member_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  remote_agent TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  name_mismatch INTEGER NOT NULL DEFAULT 0 CHECK(name_mismatch IN (0,1)),
  blocked_reason TEXT,
  remote_server_seq TEXT NOT NULL DEFAULT '0',
  min_available_seq TEXT NOT NULL DEFAULT '0',
  PRIMARY KEY(local_team,server_instance_id,remote_team_id,
              protocol_version,driver_generation,member_id),
  UNIQUE(local_team,server_instance_id,remote_team_id,
         protocol_version,driver_generation,agent)
);
CREATE TABLE IF NOT EXISTS sync_read_remote_exact (
  local_team TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  remote_team_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  driver_generation TEXT NOT NULL,
  member_id TEXT NOT NULL,
  wire_id TEXT NOT NULL,
  PRIMARY KEY(local_team,server_instance_id,remote_team_id,
              protocol_version,driver_generation,member_id,wire_id)
);
CREATE TABLE IF NOT EXISTS sync_read_aliases (
  local_team TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  remote_team_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  driver_generation TEXT NOT NULL,
  agent TEXT NOT NULL,
  local_id TEXT NOT NULL,
  wire_id TEXT NOT NULL,
  server_seq TEXT,
  PRIMARY KEY(local_team,server_instance_id,remote_team_id,
              protocol_version,driver_generation,agent,local_id),
  UNIQUE(server_instance_id,remote_team_id,protocol_version,agent,wire_id)
);
CREATE TABLE IF NOT EXISTS sync_read_prepared (
  local_team TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  remote_team_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  driver_generation TEXT NOT NULL,
  member_id TEXT NOT NULL,
  server_seq TEXT NOT NULL,
  PRIMARY KEY(local_team,server_instance_id,remote_team_id,
              protocol_version,driver_generation,member_id)
);
`,
  legacyProjection: `
INSERT INTO events(seq,type,id,team,from_agent,to_agent,body,at,legacy_id)
  SELECT m.id - :legacyOffset,'message_sent',CAST(m.id AS TEXT),
         m.team,m.from_agent,m.to_agent,m.body,m.created_at,
         -- Record which legacy row this event IS. The readers dedupe on
         -- events.legacy_id = messages.id, so a projected row without it is
         -- returned from both branches -- the same duplicate the mirror
         -- exists to avoid, arriving from the other direction (#689).
         m.id
    FROM messages m
   WHERE m.team=:team
     AND NOT EXISTS(SELECT 1 FROM events e
                     WHERE e.seq=m.id - :legacyOffset)
     -- Never project a row this store wrote as the legacy copy of an event
     -- it already has (#689). Every message is now written to both tables,
     -- so without this the projection would put the mirror back into the
     -- event log as a SECOND event -- different id, different seq, no link
     -- to the first -- and the rewind below would push that duplicate to
     -- the server and on to every other machine.
     AND NOT EXISTS(SELECT 1 FROM events e2 WHERE e2.legacy_id = m.id);
INSERT OR REPLACE INTO storage_metadata(key,value)
  VALUES('legacy_push_projected_v1','1');
`,
  legacyRewind: `
UPDATE sync_bindings
   SET push_cursor = MIN(push_cursor,
         COALESCE((SELECT MIN(seq)-1 FROM events
                    WHERE type='message_sent' AND team=:team AND seq<0),
                  push_cursor))
 WHERE local_team=:team;
`,
  pendingReservations: `
SELECT json_object('local_position',CAST(e.seq AS TEXT),'local_id',e.id,
                   'body',e.body,'at',e.at,'from_agent',e.from_agent,
                   'to_agent',e.to_agent,'reserved',m.wire_id)
  FROM events e
  JOIN sync_bindings b ON b.local_team=:team
   AND b.server_instance_id=:server AND b.remote_team_id=:remote
   AND b.protocol_version=:protocol AND b.driver_generation=:generation
  LEFT JOIN sync_messages m ON m.local_team=b.local_team
   AND m.server_instance_id=b.server_instance_id
   AND m.remote_team_id=b.remote_team_id
   AND m.protocol_version=b.protocol_version
   AND m.driver_generation=b.driver_generation AND m.local_position=e.seq
 WHERE e.type='message_sent' AND e.team=:team AND e.seq>b.push_cursor
   AND m.server_seq IS NULL
   AND (:allow_new=1 OR m.wire_id IS NOT NULL)
 ORDER BY e.seq LIMIT :limit;
`,
  reserve: `
INSERT OR IGNORE INTO sync_messages
  (local_team,server_instance_id,remote_team_id,protocol_version,
   driver_generation,local_position,local_id,wire_id,envelope_v,cipher,
   key_id,blob,direction)
VALUES(:team,:server,:remote,:protocol,:generation,:position,
       :local_id,:wire,1,:cipher,:keyId,:blob,'push');
INSERT OR IGNORE INTO sync_read_aliases
  (local_team,server_instance_id,remote_team_id,protocol_version,
   driver_generation,agent,local_id,wire_id,server_seq)
SELECT m.local_team,m.server_instance_id,m.remote_team_id,m.protocol_version,
       m.driver_generation,e.to_agent,m.local_id,m.wire_id,m.server_seq
  FROM sync_messages m JOIN events e ON e.seq=m.local_position
 WHERE m.local_team=:team AND m.server_instance_id=:server
   AND m.remote_team_id=:remote AND m.protocol_version=:protocol
   AND m.driver_generation=:generation AND m.local_position=:position
   AND EXISTS(SELECT 1 FROM events r WHERE r.type='message_read'
     AND r.team=e.team AND r.agent=e.to_agent AND r.msg_id=e.id);
`,
  pushCandidates: `
SELECT json_object('type','sync_push_candidate','local_position',
  CAST(m.local_position AS TEXT),'local_id',m.local_id,'id',m.wire_id,
  'envelope',json_object('v',m.envelope_v,'cipher',m.cipher,
                         'key_id',m.key_id,'blob',m.blob))
FROM sync_messages m JOIN sync_bindings b
  ON b.local_team=m.local_team AND b.server_instance_id=m.server_instance_id
 AND b.remote_team_id=m.remote_team_id AND b.protocol_version=m.protocol_version
 AND b.driver_generation=m.driver_generation
WHERE m.local_team=:team AND m.server_instance_id=:server
  AND m.remote_team_id=:remote AND m.protocol_version=:protocol
  AND m.driver_generation=:generation AND m.local_position>b.push_cursor
  AND m.server_seq IS NULL ORDER BY m.local_position LIMIT :limit
`,
  reconcile: `
CREATE TEMP TABLE incoming_sync_acks(
    local_position INTEGER UNIQUE,wire_id TEXT UNIQUE,server_seq TEXT UNIQUE);
  INSERT INTO incoming_sync_acks
SELECT json_extract(value,'$.local_position'),json_extract(value,'$.id'),
       json_extract(value,'$.server_seq') FROM json_each(:acks);
  CREATE TEMP TABLE sync_assert(ok INTEGER CHECK(ok=1));
  INSERT INTO sync_assert SELECT CASE WHEN COUNT(*)=:count THEN 1 ELSE 0 END
    FROM incoming_sync_acks a JOIN sync_messages m
      ON m.local_team=:team AND m.server_instance_id=:server
     AND m.remote_team_id=:remote AND m.protocol_version=:protocol
     AND m.driver_generation=:generation AND m.local_position=a.local_position
     AND m.wire_id=a.wire_id
     AND (m.server_seq IS NULL OR m.server_seq=a.server_seq);
  UPDATE sync_messages SET server_seq=(SELECT a.server_seq FROM incoming_sync_acks a
    WHERE a.local_position=sync_messages.local_position AND a.wire_id=sync_messages.wire_id)
    WHERE local_team=:team AND server_instance_id=:server AND remote_team_id=:remote
      AND protocol_version=:protocol AND driver_generation=:generation
      AND EXISTS(SELECT 1 FROM incoming_sync_acks a
        WHERE a.local_position=sync_messages.local_position AND a.wire_id=sync_messages.wire_id);
  UPDATE sync_read_aliases AS x SET server_seq=(
    SELECT m.server_seq FROM sync_messages m
     WHERE m.local_team=x.local_team AND m.server_instance_id=x.server_instance_id
       AND m.remote_team_id=x.remote_team_id AND m.protocol_version=x.protocol_version
       AND m.driver_generation=x.driver_generation AND m.local_id=x.local_id
       AND m.wire_id=x.wire_id)
   WHERE x.local_team=:team AND x.server_instance_id=:server
     AND x.remote_team_id=:remote AND x.protocol_version=:protocol
     AND x.driver_generation=:generation;
  UPDATE sync_bindings AS b SET push_cursor=COALESCE((
    SELECT MAX(e.seq) FROM events e
    WHERE e.type='message_sent' AND e.team=:team AND e.seq>b.push_cursor
      AND NOT EXISTS (
        SELECT 1 FROM events gap LEFT JOIN sync_messages gm
          ON gm.local_team=:team AND gm.server_instance_id=:server
         AND gm.remote_team_id=:remote AND gm.protocol_version=:protocol
         AND gm.driver_generation=:generation AND gm.local_position=gap.seq
        WHERE gap.type='message_sent' AND gap.team=:team
          AND gap.seq>b.push_cursor AND gap.seq<=e.seq AND gm.server_seq IS NULL
      )),b.push_cursor)
  WHERE b.local_team=:team AND b.server_instance_id=:server
    AND b.remote_team_id=:remote AND b.protocol_version=:protocol
    AND b.driver_generation=:generation;
`,
  pullEnvelope: `
INSERT OR IGNORE INTO sync_conflicts
  (local_team,server_instance_id,remote_team_id,protocol_version,
   driver_generation,server_seq,wire_id,envelope_v,cipher,key_id,blob,
   reason,observed_at)
SELECT :team,:server,:remote,:protocol,:generation,:seq,:wire,:version,
       :cipher,:keyId,:blob,
       'server sequence maps to another wire id',
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE EXISTS(SELECT 1 FROM sync_quarantine qx
  WHERE qx.server_instance_id=:server AND qx.remote_team_id=:remote
    AND qx.protocol_version=:protocol AND qx.server_seq=:seq
    AND qx.wire_id<>:wire)
   OR EXISTS(SELECT 1 FROM sync_messages mx
  WHERE mx.server_instance_id=:server AND mx.remote_team_id=:remote
    AND mx.protocol_version=:protocol AND mx.server_seq=:seq
    AND mx.wire_id<>:wire);
INSERT OR IGNORE INTO sync_conflicts
  (local_team,server_instance_id,remote_team_id,protocol_version,
   driver_generation,server_seq,wire_id,envelope_v,cipher,key_id,blob,
   reason,observed_at)
SELECT :team,:server,:remote,:protocol,:generation,:seq,:wire,:version,
       :cipher,:keyId,:blob,
       'wire id maps to another sequence or envelope',
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE EXISTS(SELECT 1 FROM sync_quarantine qx
  WHERE qx.server_instance_id=:server AND qx.remote_team_id=:remote
    AND qx.protocol_version=:protocol AND qx.wire_id=:wire
    AND (qx.server_seq<>:seq OR qx.envelope_v<>:version
      OR qx.cipher<>:cipher
      OR COALESCE(qx.key_id,'')<>:key_id
      OR qx.blob<>:blob))
   OR EXISTS(SELECT 1 FROM sync_messages mx
  WHERE mx.server_instance_id=:server AND mx.remote_team_id=:remote
    AND mx.protocol_version=:protocol AND mx.wire_id=:wire
    AND (mx.server_seq IS NOT NULL AND mx.server_seq<>:seq
      OR mx.envelope_v<>:version OR mx.cipher<>:cipher
      OR COALESCE(mx.key_id,'')<>:key_id
      OR mx.blob<>:blob));
INSERT OR IGNORE INTO sync_quarantine
  (local_team,server_instance_id,remote_team_id,protocol_version,
   driver_generation,server_seq,wire_id,server_received_at,envelope_v,
   cipher,key_id,blob,status,policy_revision,local_security_revision,reason)
VALUES(:team,:server,:remote,:protocol,:generation,:seq,:wire,
  :received,:version,:cipher,:keyId,
  :blob,:status,:policy,
  :local_rev,:reason);
UPDATE sync_quarantine SET status=:status,
    policy_revision=:policy,
    local_security_revision=:local_rev,
    reason=:reason
 WHERE server_instance_id=:server AND remote_team_id=:remote
   AND protocol_version=:protocol AND wire_id=:wire
   AND server_seq=:seq AND envelope_v=:version
   AND cipher=:cipher
   AND COALESCE(key_id,'')=:key_id
   AND blob=:blob
   AND status NOT IN ('corrupt_state','imported','reconciled');
UPDATE sync_quarantine SET status='corrupt_state',reason='wire envelope mismatch'
 WHERE server_instance_id=:server AND remote_team_id=:remote
   AND protocol_version=:protocol AND wire_id=:wire
   AND (server_seq<>:seq OR envelope_v<>:version OR cipher<>:cipher
        OR COALESCE(key_id,'')<>:key_id
        OR blob<>:blob);
UPDATE sync_quarantine SET status='corrupt_state',reason='binding sequence conflict'
 WHERE server_instance_id=:server AND remote_team_id=:remote
   AND protocol_version=:protocol AND wire_id=:wire
   AND EXISTS(SELECT 1 FROM sync_conflicts cx
     WHERE cx.server_instance_id=:server AND cx.remote_team_id=:remote
       AND cx.protocol_version=:protocol AND cx.wire_id=:wire);
UPDATE sync_quarantine SET status='corrupt_state',reason='mapped envelope mismatch'
 WHERE server_instance_id=:server AND remote_team_id=:remote
   AND protocol_version=:protocol AND wire_id=:wire AND EXISTS(
     SELECT 1 FROM sync_messages m WHERE m.server_instance_id=:server
       AND m.remote_team_id=:remote AND m.protocol_version=:protocol
       AND m.wire_id=:wire AND (m.envelope_v<>:version OR m.cipher<>:cipher
         OR COALESCE(m.key_id,'')<>:key_id
         OR m.blob<>:blob
         OR (m.server_seq IS NOT NULL AND m.server_seq<>:seq)));
UPDATE sync_messages SET server_seq=:seq WHERE server_instance_id=:server
  AND remote_team_id=:remote AND protocol_version=:protocol AND wire_id=:wire
  AND envelope_v=:version AND cipher=:cipher
  AND COALESCE(key_id,'')=:key_id
  AND blob=:blob AND (server_seq IS NULL OR server_seq=:seq)
  AND EXISTS(SELECT 1 FROM sync_quarantine qx
    WHERE qx.server_instance_id=:server AND qx.remote_team_id=:remote
      AND qx.protocol_version=:protocol AND qx.wire_id=:wire
      AND qx.status='importable');
UPDATE sync_quarantine SET status='reconciled' WHERE server_instance_id=:server
  AND remote_team_id=:remote AND protocol_version=:protocol AND wire_id=:wire
  AND status='importable' AND EXISTS(SELECT 1 FROM sync_messages m
    WHERE m.server_instance_id=:server AND m.remote_team_id=:remote
      AND m.protocol_version=:protocol AND m.wire_id=:wire AND m.server_seq=:seq);
`,
  pullMessage: `
INSERT INTO events(type,id,team,from_agent,to_agent,body,at)
SELECT 'message_sent',:local_id,:team,:from,
       :to,:body,:at
WHERE NOT EXISTS(SELECT 1 FROM sync_messages m
  WHERE m.server_instance_id=:server AND m.remote_team_id=:remote
    AND m.protocol_version=:protocol AND m.wire_id=:wire)
  AND NOT EXISTS(SELECT 1 FROM sync_quarantine qx
  WHERE qx.server_instance_id=:server AND qx.remote_team_id=:remote
    AND qx.protocol_version=:protocol AND qx.wire_id=:wire
    AND qx.status='corrupt_state')
  AND NOT EXISTS(SELECT 1 FROM sync_conflicts cx
  WHERE cx.server_instance_id=:server AND cx.remote_team_id=:remote
    AND cx.protocol_version=:protocol AND cx.wire_id=:wire);
-- Mirror into the legacy table, which other software still reads
-- (#689). This is the arrival path for anything sent from another
-- machine: mirroring only local sends would leave those readers seeing
-- one side of a conversation, and that is the side this exists for.
--
-- Keyed off the event actually having been inserted rather than
-- repeating the three-part duplicate guard above. If the event was
-- skipped there is no row with this id, so neither statement fires and
-- last_insert_rowid() is never read.
INSERT INTO messages(team,from_agent,to_agent,body,created_at)
SELECT :team,:from,:to,
       :body,:at
 WHERE EXISTS(SELECT 1 FROM events e
               WHERE e.id=:local_id AND e.legacy_id IS NULL);
UPDATE events SET legacy_id=last_insert_rowid()
 WHERE id=:local_id AND legacy_id IS NULL;
INSERT OR IGNORE INTO sync_messages
  (local_team,server_instance_id,remote_team_id,protocol_version,
   driver_generation,local_position,local_id,wire_id,envelope_v,cipher,
   key_id,blob,server_seq,direction)
SELECT :team,:server,:remote,:protocol,:generation,seq,id,:wire,:version,
       :cipher,:keyId,:blob,:seq,'pull'
  FROM events WHERE id=:local_id;
UPDATE sync_quarantine SET status='imported' WHERE server_instance_id=:server
  AND remote_team_id=:remote AND protocol_version=:protocol AND wire_id=:wire
  AND status<>'corrupt_state' AND EXISTS(SELECT 1 FROM sync_messages m
    WHERE m.server_instance_id=:server AND m.remote_team_id=:remote
      AND m.protocol_version=:protocol AND m.wire_id=:wire
      AND m.direction='pull');
`,
  pullOutcomes: `
SELECT json_object('type','sync_apply_outcome','id',wire_id,
                   'server_seq',server_seq,'status',status)
  FROM sync_quarantine WHERE server_instance_id=:server
   AND remote_team_id=:remote AND protocol_version=:protocol
   AND wire_id IN (SELECT value FROM json_each(:wires))
UNION ALL
SELECT json_object('type','sync_apply_outcome','id',c.wire_id,
                   'server_seq',c.server_seq,'status','corrupt_state')
  FROM sync_conflicts c WHERE c.server_instance_id=:server
   AND c.remote_team_id=:remote AND c.protocol_version=:protocol
   AND c.wire_id IN (SELECT value FROM json_each(:wires))
   AND NOT EXISTS(SELECT 1 FROM sync_quarantine qx
     WHERE qx.server_instance_id=c.server_instance_id
       AND qx.remote_team_id=c.remote_team_id
       AND qx.protocol_version=c.protocol_version AND qx.wire_id=c.wire_id)
`,
  reprocess: `
WITH candidates AS (
  SELECT server_seq,wire_id,server_received_at,envelope_v,cipher,key_id,blob,status
    FROM sync_quarantine
   WHERE local_team=:team AND server_instance_id=:server
     AND remote_team_id=:remote AND protocol_version=:protocol
     AND driver_generation=:generation
     AND status IN ('unsupported_cipher','pending_key','authentication_failed',
                    'malformed','policy_violation')
     AND (:after_seq IS NULL OR CAST(server_seq AS INTEGER)>:after_seq OR
  (CAST(server_seq AS INTEGER)=:after_seq AND wire_id>:after_wire))
   ORDER BY CAST(server_seq AS INTEGER),wire_id LIMIT (:limit + 1)
), output AS (
  SELECT 0 AS trailer,CAST(server_seq AS INTEGER) AS sequence_order,wire_id,
    json_object('type','sync_reprocess_candidate','server_seq',server_seq,
      'id',wire_id,'server_received_at',server_received_at,
      'envelope',json_object('v',envelope_v,'cipher',cipher,'key_id',key_id,'blob',blob),
      'prior_status',status) AS record
  FROM candidates ORDER BY CAST(server_seq AS INTEGER),wire_id LIMIT :limit
), trailer AS (
  SELECT 1 AS trailer,NULL AS sequence_order,NULL AS wire_id,
    json_object('type','sync_reprocess_page','next_after',
      CASE WHEN COUNT(*)>:limit THEN (
        SELECT server_seq||':'||wire_id FROM candidates
         ORDER BY CAST(server_seq AS INTEGER),wire_id LIMIT 1 OFFSET (:limit - 1))
        ELSE NULL END,
      'has_more',CASE WHEN COUNT(*)>:limit THEN json('true') ELSE json('false') END
    ) AS record
  FROM candidates
)
SELECT record FROM (SELECT * FROM output UNION ALL SELECT * FROM trailer)
 ORDER BY trailer,sequence_order,wire_id
`,
  unread: `
SELECT j FROM (
  SELECT json_object('type','message_sent','id',e.id,'team',e.team,
           'from',e.from_agent,'to',e.to_agent,'body',e.body,'at',e.at) AS j,
         e.at AS ts, 1 AS src, e.seq AS ord
  FROM events e
  WHERE e.type='message_sent' AND e.team=:team AND e.to_agent=:agent
    AND e.seq>COALESCE((SELECT local_position FROM read_cursors
      WHERE team=:team AND agent=:agent),0)
    AND NOT EXISTS (SELECT 1 FROM events r WHERE r.type='message_read'
                    AND r.team=e.team AND r.agent=:agent AND r.msg_id=e.id)
  UNION ALL
  SELECT json_object('type','message_sent','id',CAST(m.id AS TEXT),'team',m.team,
           'from',m.from_agent,'to',m.to_agent,'body',m.body,'at',m.created_at) AS j,
         m.created_at AS ts, 0 AS src, m.id AS ord
  FROM messages m
  WHERE m.team=:team AND m.to_agent=:agent AND m.read_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM events r WHERE r.type='message_read'
                    AND r.team=m.team AND r.agent=:agent AND r.msg_id=CAST(m.id AS TEXT))
    -- Skip the copy of a message that is already in the event log. Every
    -- message is written to both tables so external readers of the legacy
    -- one keep working (#689); without this the union lists it twice, and
    -- marking one read leaves the other behind because the two branches
    -- number rows in different spaces.
    --
    -- Live space only (seq > 0). A legacy row that was PROJECTED for push
    -- also carries an event, but at a negative seq, deliberately below every
    -- read cursor -- so the events branch above can never return it. Skipping
    -- the legacy row on account of that event would remove the message from
    -- the inbox entirely while history still showed it. Measured: the first
    -- version of this dedupe did exactly that.
    AND NOT EXISTS (SELECT 1 FROM events e2
                     WHERE e2.legacy_id = m.id AND e2.seq > 0)
)
ORDER BY ts, src, ord ;
`,
  ackFrontier: `
INSERT OR IGNORE INTO read_cursors(team,agent,local_position)
  VALUES(:team,:agent,0);
UPDATE read_cursors SET local_position=MAX(local_position,COALESCE((
  SELECT MIN(e.seq)-1 FROM events e
   WHERE e.type='message_sent' AND e.team=:team AND e.to_agent=:agent
     AND e.seq>read_cursors.local_position
     AND e.seq<=MIN(:target,COALESCE((SELECT seq FROM sqlite_sequence WHERE name='events'),0))
     AND NOT EXISTS(SELECT 1 FROM events r WHERE r.type='message_read'
       AND r.team=e.team AND r.agent=:agent AND r.msg_id=e.id)
),MIN(:target,COALESCE((SELECT seq FROM sqlite_sequence WHERE name='events'),0))))
WHERE team=:team AND agent=:agent;
`,
  rosterProjection: `
WITH
source(doc) AS (
  SELECT CASE
    WHEN length(rtrim(:journal, char(10))) = 0
      THEN '[]'
    ELSE '[' || replace(
      rtrim(:journal, char(10)),
      char(10), ',') || ']'
  END
),
raw_records(physical_ord,event) AS (
  SELECT CAST(key AS INTEGER), value FROM source, json_each(source.doc)
),
sync_order AS (
  SELECT json_extract(event,'$.mutation_id') AS mutation_id,
         MIN(CAST(json_extract(event,'$.server_seq') AS INTEGER)) AS server_seq
    FROM raw_records
   WHERE json_extract(event,'$.type')='roster_synced'
   GROUP BY json_extract(event,'$.mutation_id')
),
records(ord,event) AS (
  SELECT row_number() OVER (
           ORDER BY CASE WHEN s.server_seq IS NULL THEN 1 ELSE 0 END,
                    s.server_seq,r.physical_ord
         ) - 1,
         r.event
    FROM raw_records r
    LEFT JOIN sync_order s
      ON s.mutation_id=json_extract(r.event,'$.id')
   WHERE json_extract(r.event,'$.type')
         IN ('member_joined','member_left','member_renamed')
),
normalized AS (
  SELECT ord,json_extract(event,'$.type') AS type,
         json_extract(event,'$.member_id') AS member_id,
         json_extract(event,'$.name') AS name,
         json_extract(event,'$.from') AS old_name,
         json_extract(event,'$.to') AS new_name
    FROM records
),
fold(ord,owners,current_names,active) AS (
  SELECT -1,json_object(),json_object(),json_object()
  UNION ALL
  SELECT n.ord,
    CASE
      WHEN n.type='member_joined'
       AND (json_extract(f.owners,'$.' || json_quote(n.name)) IS NULL
         OR (json_extract(f.owners,'$.' || json_quote(n.name))=n.member_id
           AND json_extract(f.active,'$.' || json_quote(n.member_id))=0
           AND json_extract(f.current_names,'$.' || json_quote(n.member_id))=n.name))
        THEN json_set(f.owners,'$.' || json_quote(n.name),n.member_id)
      WHEN n.type='member_renamed'
       AND json_extract(f.active,'$.' || json_quote(n.member_id))=1
       AND json_extract(f.current_names,'$.' || json_quote(n.member_id))=n.old_name
       AND COALESCE(json_extract(f.owners,'$.' || json_quote(n.new_name)),
                    n.member_id)=n.member_id
        THEN json_set(f.owners,'$.' || json_quote(n.new_name),n.member_id)
      ELSE f.owners
    END,
    CASE
      WHEN n.type='member_joined'
       AND (json_extract(f.owners,'$.' || json_quote(n.name)) IS NULL
         OR (json_extract(f.owners,'$.' || json_quote(n.name))=n.member_id
           AND json_extract(f.active,'$.' || json_quote(n.member_id))=0
           AND json_extract(f.current_names,'$.' || json_quote(n.member_id))=n.name))
        THEN json_set(f.current_names,'$.' || json_quote(n.member_id),n.name)
      WHEN n.type='member_renamed'
       AND json_extract(f.active,'$.' || json_quote(n.member_id))=1
       AND json_extract(f.current_names,'$.' || json_quote(n.member_id))=n.old_name
       AND COALESCE(json_extract(f.owners,'$.' || json_quote(n.new_name)),
                    n.member_id)=n.member_id
        THEN json_set(f.current_names,'$.' || json_quote(n.member_id),n.new_name)
      ELSE f.current_names
    END,
    CASE
      WHEN n.type='member_joined'
       AND (json_extract(f.owners,'$.' || json_quote(n.name)) IS NULL
         OR (json_extract(f.owners,'$.' || json_quote(n.name))=n.member_id
           AND json_extract(f.active,'$.' || json_quote(n.member_id))=0
           AND json_extract(f.current_names,'$.' || json_quote(n.member_id))=n.name))
        THEN json_set(f.active,'$.' || json_quote(n.member_id),1)
      WHEN n.type='member_left'
       AND json_extract(f.active,'$.' || json_quote(n.member_id))=1
       AND json_extract(f.current_names,'$.' || json_quote(n.member_id))=n.name
        THEN json_set(f.active,'$.' || json_quote(n.member_id),0)
      ELSE f.active
    END
  FROM fold f JOIN normalized n ON n.ord=f.ord+1
),
final AS (
  SELECT owners,current_names,active FROM fold ORDER BY ord DESC LIMIT 1
),
existing AS (
  SELECT key AS name,value,
         json_extract(value,'$.member_id') AS member_id
    FROM json_each(json_extract(
      :config, '$.agents'))
),
projected AS (
  SELECT c.value AS name,c.key AS member_id,
         COALESCE(
           (SELECT e.value FROM existing e
             WHERE e.member_id=c.key LIMIT 1),
           (SELECT json_set(e.value,'$.member_id',c.key)
              FROM existing e
             WHERE e.name=c.value LIMIT 1),
           json_object('member_id',c.key,'registrations',json_array())
         ) AS agent
    FROM final f,json_each(f.current_names) c
   WHERE json_extract(f.active,'$.' || json_quote(c.key))=1
     AND json_extract(f.owners,'$.' || json_quote(c.value))=c.key
),
agents(value) AS (
  SELECT COALESCE(json_group_object(name,json(agent)),json_object())
    FROM projected
),
retired(value) AS (
  SELECT COALESCE(json_group_object(c.value,
           json(json_object('member_id',c.key))),json_object())
    FROM final f,json_each(f.current_names) c
   WHERE json_extract(f.active,'$.' || json_quote(c.key))=0
     AND json_extract(f.owners,'$.' || json_quote(c.value))=c.key
)
SELECT json_set(:config,
                '$.agents',json(agents.value),
                '$.retired_members',json(retired.value))
  FROM agents,retired;
`,
  readPrepare: `
CREATE TEMP TABLE incoming_read_members(member_id TEXT UNIQUE,agent TEXT UNIQUE);
  CREATE TEMP TABLE local_read_agents(agent TEXT PRIMARY KEY);
  INSERT INTO incoming_read_members
SELECT json_extract(value,'$.member_id'),json_extract(value,'$.name') FROM json_each(:members);
  INSERT INTO local_read_agents SELECT value FROM json_each(:localAgents);
  UPDATE sync_read_members SET active=0 WHERE local_team=:team
    AND server_instance_id=:server AND remote_team_id=:remote
    AND protocol_version=:protocol AND driver_generation=:generation;
  INSERT INTO sync_read_members
    (local_team,server_instance_id,remote_team_id,protocol_version,
     driver_generation,member_id,agent,remote_agent,active,name_mismatch,
     remote_server_seq,min_available_seq)
  SELECT :team,:server,:remote,:protocol,:generation,member_id,agent,agent,1,
         CASE WHEN EXISTS(SELECT 1 FROM local_read_agents l WHERE l.agent=incoming_read_members.agent)
              THEN 0 ELSE 1 END,
         CAST(:floor AS TEXT),CAST(:floor AS TEXT) FROM incoming_read_members WHERE 1
  ON CONFLICT(local_team,server_instance_id,remote_team_id,protocol_version,
              driver_generation,member_id) DO UPDATE SET
    remote_agent=excluded.agent,active=1,
    name_mismatch=CASE WHEN sync_read_members.agent=excluded.agent
      AND EXISTS(SELECT 1 FROM local_read_agents l WHERE l.agent=excluded.agent)
      THEN 0 ELSE 1 END,
    remote_server_seq=CAST(MAX(CAST(sync_read_members.remote_server_seq AS INTEGER),:floor) AS TEXT),
    min_available_seq=CAST(MAX(CAST(sync_read_members.min_available_seq AS INTEGER),:floor) AS TEXT);
  INSERT OR IGNORE INTO sync_read_aliases
    (local_team,server_instance_id,remote_team_id,protocol_version,
     driver_generation,agent,local_id,wire_id,server_seq)
  SELECT m.local_team,m.server_instance_id,m.remote_team_id,m.protocol_version,
         m.driver_generation,e.to_agent,m.local_id,m.wire_id,m.server_seq
    FROM sync_messages m JOIN events e ON e.seq=m.local_position
   WHERE m.local_team=:team AND m.server_instance_id=:server
     AND m.remote_team_id=:remote AND m.protocol_version=:protocol
     AND m.driver_generation=:generation AND m.server_seq IS NOT NULL
     AND EXISTS(SELECT 1 FROM events r WHERE r.type='message_read'
       AND r.team=e.team AND r.agent=e.to_agent AND r.msg_id=e.id);
  UPDATE sync_read_aliases AS x SET server_seq=(
    SELECT m.server_seq FROM sync_messages m
     WHERE m.local_team=x.local_team AND m.server_instance_id=x.server_instance_id
       AND m.remote_team_id=x.remote_team_id AND m.protocol_version=x.protocol_version
       AND m.driver_generation=x.driver_generation AND m.local_id=x.local_id
       AND m.wire_id=x.wire_id)
   WHERE x.local_team=:team AND x.server_instance_id=:server
     AND x.remote_team_id=:remote AND x.protocol_version=:protocol
     AND x.driver_generation=:generation AND x.server_seq IS NULL;
  DELETE FROM sync_read_prepared WHERE local_team=:team
    AND server_instance_id=:server AND remote_team_id=:remote
    AND protocol_version=:protocol AND driver_generation=:generation;
  INSERT INTO sync_read_prepared
    (local_team,server_instance_id,remote_team_id,protocol_version,
     driver_generation,member_id,server_seq)
  WITH ordered AS (
    SELECT rm.member_id,rm.agent,CAST(rm.remote_server_seq AS INTEGER) AS base,
           CAST(b.transport_cursor AS INTEGER) AS tip,
           CAST(q.server_seq AS INTEGER) AS seq,q.status,m.local_position,e.to_agent,
           ROW_NUMBER() OVER(PARTITION BY rm.member_id ORDER BY CAST(q.server_seq AS INTEGER)) AS rn
      FROM sync_read_members rm JOIN sync_bindings b
        ON b.local_team=rm.local_team AND b.server_instance_id=rm.server_instance_id
       AND b.remote_team_id=rm.remote_team_id AND b.protocol_version=rm.protocol_version
       AND b.driver_generation=rm.driver_generation
      LEFT JOIN sync_quarantine q ON q.local_team=rm.local_team
       AND q.server_instance_id=rm.server_instance_id AND q.remote_team_id=rm.remote_team_id
       AND q.protocol_version=rm.protocol_version AND q.driver_generation=rm.driver_generation
       AND CAST(q.server_seq AS INTEGER)>CAST(rm.remote_server_seq AS INTEGER)
       AND CAST(q.server_seq AS INTEGER)<=MIN(CAST(b.transport_cursor AS INTEGER),:current)
      LEFT JOIN sync_messages m ON m.server_instance_id=rm.server_instance_id
       AND m.remote_team_id=rm.remote_team_id AND m.protocol_version=rm.protocol_version
       AND m.wire_id=q.wire_id
      LEFT JOIN events e ON e.seq=m.local_position
     WHERE rm.local_team=:team AND rm.server_instance_id=:server
       AND rm.remote_team_id=:remote AND rm.protocol_version=:protocol
       AND rm.driver_generation=:generation AND rm.active=1
       AND rm.name_mismatch=0
  ), bad AS (
    SELECT member_id,MIN(base+rn) AS seq FROM ordered
     WHERE seq IS NULL OR seq<>base+rn OR status NOT IN ('imported','reconciled')
        OR local_position IS NULL
        OR (to_agent=agent AND local_position>COALESCE((SELECT local_position
              FROM read_cursors c WHERE c.team=:team AND c.agent=ordered.agent),0)
            AND NOT EXISTS(SELECT 1 FROM events r WHERE r.type='message_read'
              AND r.team=:team AND r.agent=ordered.agent
              AND r.msg_id=(SELECT id FROM events se WHERE se.seq=ordered.local_position)))
     GROUP BY member_id
  )
  SELECT :team,:server,:remote,:protocol,:generation,rm.member_id,
    CAST(MAX(CAST(rm.remote_server_seq AS INTEGER),
    MIN(CAST(b.transport_cursor AS INTEGER),:current,COALESCE(bad.seq-1,:current))) AS TEXT)
    FROM sync_read_members rm JOIN sync_bindings b
      ON b.local_team=rm.local_team AND b.server_instance_id=rm.server_instance_id
     AND b.remote_team_id=rm.remote_team_id AND b.protocol_version=rm.protocol_version
     AND b.driver_generation=rm.driver_generation
    LEFT JOIN bad ON bad.member_id=rm.member_id
   WHERE rm.local_team=:team AND rm.server_instance_id=:server
     AND rm.remote_team_id=:remote AND rm.protocol_version=:protocol
     AND rm.driver_generation=:generation AND rm.active=1
     AND rm.name_mismatch=0;
`,
  readPrepared: `
SELECT json_object('type','sync_read_frontier','member_id',f.member_id,
      'server_seq',f.server_seq) FROM sync_read_prepared f JOIN sync_read_members rm
      ON rm.local_team=f.local_team AND rm.server_instance_id=f.server_instance_id
     AND rm.remote_team_id=f.remote_team_id AND rm.protocol_version=f.protocol_version
     AND rm.driver_generation=f.driver_generation AND rm.member_id=f.member_id
     WHERE f.local_team=:team AND f.server_instance_id=:server AND f.remote_team_id=:remote
      AND f.protocol_version=:protocol AND f.driver_generation=:generation
      AND rm.blocked_reason IS NULL ORDER BY f.member_id;
    SELECT json_object('type','sync_read_exact','member_id',rm.member_id,'wire_id',x.wire_id)
      FROM sync_read_aliases x JOIN sync_read_members rm
        ON rm.local_team=x.local_team AND rm.server_instance_id=x.server_instance_id
       AND rm.remote_team_id=x.remote_team_id AND rm.protocol_version=x.protocol_version
       AND rm.driver_generation=x.driver_generation AND rm.agent=x.agent AND rm.active=1
       AND rm.blocked_reason IS NULL
      JOIN sync_read_prepared f ON f.local_team=rm.local_team
       AND f.server_instance_id=rm.server_instance_id AND f.remote_team_id=rm.remote_team_id
       AND f.protocol_version=rm.protocol_version AND f.driver_generation=rm.driver_generation
       AND f.member_id=rm.member_id
     WHERE x.local_team=:team AND x.server_instance_id=:server
       AND x.remote_team_id=:remote AND x.protocol_version=:protocol
       AND x.driver_generation=:generation AND x.server_seq IS NOT NULL
       AND CAST(x.server_seq AS INTEGER)>f.server_seq
     ORDER BY rm.member_id,x.wire_id;
`,
  readBlocked: `
SELECT json_object('type','sync_read_blocked','member_id',member_id,
      'reason',CASE WHEN name_mismatch=1 THEN 'member-name-mismatch' ELSE blocked_reason END)
      FROM sync_read_members WHERE local_team=:team AND server_instance_id=:server
       AND remote_team_id=:remote AND protocol_version=:protocol
       AND driver_generation=:generation AND active=1
       AND (name_mismatch=1 OR blocked_reason IS NOT NULL) ORDER BY member_id;
`,
  readApply: `
UPDATE sync_read_members SET
  min_available_seq=CAST(MAX(CAST(min_available_seq AS INTEGER),:floor) AS TEXT),
  remote_server_seq=CAST(MAX(CAST(remote_server_seq AS INTEGER),:floor) AS TEXT)
 WHERE local_team=:team AND server_instance_id=:server AND remote_team_id=:remote
   AND protocol_version=:protocol AND driver_generation=:generation AND active=1;
INSERT INTO events(type,id,team,agent,msg_id,at)
SELECT 'message_read',lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||
       '-7'||substr(lower(hex(randomblob(2))),2)||'-8'||substr(lower(hex(randomblob(2))),2)||
       '-'||lower(hex(randomblob(6))),e.team,rm.agent,e.id,
       strftime('%Y-%m-%dT%H:%M:%SZ','now')
  FROM sync_read_members rm JOIN sync_messages m
    ON m.local_team=rm.local_team AND m.server_instance_id=rm.server_instance_id
   AND m.remote_team_id=rm.remote_team_id AND m.protocol_version=rm.protocol_version
   AND m.driver_generation=rm.driver_generation AND m.server_seq IS NOT NULL
  JOIN events e ON e.seq=m.local_position
  LEFT JOIN sync_quarantine q ON q.server_instance_id=m.server_instance_id
   AND q.remote_team_id=m.remote_team_id AND q.protocol_version=m.protocol_version
   AND q.wire_id=m.wire_id
 WHERE rm.local_team=:team AND rm.server_instance_id=:server
   AND rm.remote_team_id=:remote AND rm.protocol_version=:protocol
   AND rm.driver_generation=:generation AND rm.active=1 AND e.to_agent=rm.agent
   AND (m.direction='push' OR q.status IN ('imported','reconciled'))
   AND (CAST(m.server_seq AS INTEGER)<=CAST(rm.remote_server_seq AS INTEGER)
     OR EXISTS(SELECT 1 FROM sync_read_remote_exact x
       WHERE x.local_team=rm.local_team AND x.server_instance_id=rm.server_instance_id
         AND x.remote_team_id=rm.remote_team_id AND x.protocol_version=rm.protocol_version
         AND x.driver_generation=rm.driver_generation AND x.member_id=rm.member_id
         AND x.wire_id=m.wire_id))
   AND NOT EXISTS(SELECT 1 FROM events r WHERE r.type='message_read'
     AND r.team=e.team AND r.agent=rm.agent AND r.msg_id=e.id);
INSERT OR IGNORE INTO read_cursors(team,agent,local_position)
  SELECT :team,agent,0 FROM sync_read_members WHERE local_team=:team
   AND server_instance_id=:server AND remote_team_id=:remote
   AND protocol_version=:protocol AND driver_generation=:generation AND active=1;
UPDATE read_cursors SET local_position=MAX(local_position,COALESCE((
  SELECT MIN(e.seq)-1 FROM events e WHERE e.type='message_sent' AND e.team=:team
   AND e.to_agent=read_cursors.agent AND e.seq>read_cursors.local_position
   AND NOT EXISTS(SELECT 1 FROM events r WHERE r.type='message_read'
     AND r.team=e.team AND r.agent=read_cursors.agent AND r.msg_id=e.id)
),COALESCE((SELECT seq FROM sqlite_sequence WHERE name='events'),0))) WHERE team=:team AND agent IN (
  SELECT agent FROM sync_read_members WHERE local_team=:team
   AND server_instance_id=:server AND remote_team_id=:remote
   AND protocol_version=:protocol AND driver_generation=:generation AND active=1);
DELETE FROM sync_read_remote_exact AS x WHERE x.local_team=:team
  AND x.server_instance_id=:server AND x.remote_team_id=:remote
  AND x.protocol_version=:protocol AND x.driver_generation=:generation
  AND EXISTS(SELECT 1 FROM sync_messages m JOIN sync_read_members rm
    ON rm.local_team=x.local_team AND rm.server_instance_id=x.server_instance_id
   AND rm.remote_team_id=x.remote_team_id AND rm.protocol_version=x.protocol_version
   AND rm.driver_generation=x.driver_generation AND rm.member_id=x.member_id
   WHERE m.server_instance_id=x.server_instance_id AND m.remote_team_id=x.remote_team_id
     AND m.protocol_version=x.protocol_version AND m.wire_id=x.wire_id
     AND m.server_seq IS NOT NULL
     AND CAST(m.server_seq AS INTEGER)<=CAST(rm.remote_server_seq AS INTEGER));
DELETE FROM sync_read_aliases AS x WHERE x.local_team=:team
  AND x.server_instance_id=:server AND x.remote_team_id=:remote
  AND x.protocol_version=:protocol AND x.driver_generation=:generation
  AND x.server_seq IS NOT NULL AND EXISTS(SELECT 1 FROM sync_read_members rm
    WHERE rm.local_team=x.local_team AND rm.server_instance_id=x.server_instance_id
      AND rm.remote_team_id=x.remote_team_id AND rm.protocol_version=x.protocol_version
      AND rm.driver_generation=x.driver_generation AND rm.agent=x.agent
      AND CAST(x.server_seq AS INTEGER)<=CAST(rm.remote_server_seq AS INTEGER));
`,
};
