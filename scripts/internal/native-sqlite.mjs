import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { now, uuid7 } from "./native-files.mjs";
import { sqliteSQL as query } from "./native-sql.mjs";
import { runSealBatch } from "./sync-cipher.mjs";

const binding = "local_team=:team AND server_instance_id=:server AND remote_team_id=:remote AND protocol_version=:protocol AND driver_generation=:generation";
const ensureBinding = `INSERT OR IGNORE INTO sync_bindings
  (local_team,server_instance_id,remote_team_id,protocol_version,driver_generation)
  VALUES(:team,:server,:remote,:protocol,:generation)`;
const highwater = "COALESCE((SELECT seq FROM sqlite_sequence WHERE name='events'),0)";
const wireId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const memberId = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const sequence = /^(0|[1-9][0-9]*)$/u;
const statuses = new Set(["importable", "unsupported_cipher", "pending_key",
  "authentication_failed", "malformed", "policy_violation"]);

function statements(db, sql, values, getRows = false) {
  // Multi-statement blocks consist of repository SQL, with no semicolons in
  // string literals. Request data is bound separately.
  const results = [];
  for (const part of sql.split(/;[ \t]*(?:\r?\n|$)/u)) {
    if (!part.trim()) continue;
    const stmt = db.prepare(part);
    stmt.setAllowUnknownNamedParameters(true);
    results.push(getRows ? stmt.all(values) : stmt.run(values));
  }
  return results;
}

function jsonRows(db, sql, values) {
  return statements(db, sql, values, true).flat().map((row) => JSON.parse(Object.values(row)[0]));
}

function transaction(db, write) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
}

function init(db) {
  if (columns(db, "events").size === 0) {
    db.exec(query.schema);
    return;
  }
  const migrated = columns(db, "storage_metadata").size > 0 &&
    db.prepare("SELECT 1 FROM storage_metadata WHERE key='read_cursor_v1'").get();
  if (migrated && columns(db, "events").has("legacy_id")) return;
  transaction(db, () => {
    if (!columns(db, "events").has("legacy_id")) db.exec("ALTER TABLE events ADD COLUMN legacy_id INTEGER");
    db.exec(query.schema.replace("PRAGMA journal_mode=WAL;", ""));
  });
}

export function useSQLite(path, operation, { create = true } = {}) {
  if (!create && !existsSync(path)) return [];
  if (create) mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=2500");
    init(db);
    const result = operation(db);
    if (result instanceof Promise) return result.catch((error) => {
      if (error.errcode === 5 || error.errcode === 6) error.retryable = true;
      throw error;
    }).finally(() => db.close());
    db.close();
    return result;
  } catch (error) {
    db.close();
    if (error.errcode === 5 || error.errcode === 6) error.retryable = true;
    throw error;
  }
}

export function sendSQLite(path, message) {
  return useSQLite(path, (db) => transaction(db, () => {
    statements(db, `INSERT INTO messages(team,from_agent,to_agent,body,created_at)
      VALUES(:team,:from,:to,:body,:at);
      INSERT INTO events(type,id,team,from_agent,to_agent,body,at,legacy_id)
      VALUES('message_sent',:id,:team,:from,:to,:body,:at,last_insert_rowid());`, message);
  }));
}

export function unreadSQLite(path, team, agent) {
  return useSQLite(path, (db) => jsonRows(db, query.unread, { team, agent }), { create: false });
}

export function ackSQLite(path, team, agent, ids) {
  if (ids.length === 0) return;
  useSQLite(path, (db) => transaction(db, () => {
    const at = now();
    for (const id of ids) {
      statements(db, `INSERT INTO events(type,id,team,agent,msg_id,at)
        SELECT 'message_read',:read_id,:team,:agent,:id,:at
        WHERE NOT EXISTS(SELECT 1 FROM events WHERE type='message_read'
          AND team=:team AND agent=:agent AND msg_id=:id)
        AND (EXISTS(SELECT 1 FROM events WHERE type='message_sent'
          AND team=:team AND to_agent=:agent AND id=:id)
          OR EXISTS(SELECT 1 FROM messages WHERE team=:team AND to_agent=:agent AND CAST(id AS TEXT)=:id));
        UPDATE messages SET read_at=:at WHERE read_at IS NULL AND id=(
         SELECT legacy_id FROM events WHERE type='message_sent' AND team=:team
          AND to_agent=:agent AND id=:id AND legacy_id IS NOT NULL);`,
      { team, agent, id, at, read_id: uuid7() });
    }
    const { target } = db.prepare(`SELECT ${highwater} AS target`).get();
    statements(db, query.ackFrontier, { team, agent, target });
  }), { create: false });
}

export function projectRoster(journal, config) {
  const db = new DatabaseSync(":memory:");
  try {
    return db.prepare(query.rosterProjection).get({ journal, config });
  } finally { db.close(); }
}

function syncSchema(db) {
  let generation;
  if (columns(db, "sync_store_metadata").size > 0) {
    generation = db.prepare("SELECT generation FROM sync_store_metadata WHERE singleton=1").get()?.generation;
  }
  if (generation && columns(db, "sync_read_members").has("remote_agent")) return generation;
  return transaction(db, () => {
    db.exec(query.syncSchema);
    if (!columns(db, "sync_read_members").has("remote_agent")) {
      db.exec(`ALTER TABLE sync_read_members ADD COLUMN remote_agent TEXT NOT NULL DEFAULT '';
        ALTER TABLE sync_read_members ADD COLUMN name_mismatch INTEGER NOT NULL DEFAULT 0
          CHECK(name_mismatch IN (0,1));
        ALTER TABLE sync_read_members ADD COLUMN blocked_reason TEXT;
        UPDATE sync_read_members SET remote_agent=agent;`);
    }
    db.prepare("INSERT OR IGNORE INTO sync_store_metadata VALUES(1,?)").run(randomUUID());
    return db.prepare("SELECT generation FROM sync_store_metadata WHERE singleton=1").get().generation;
  });
}

function state(db, context) {
  return jsonRows(db, `SELECT json_object('type','sync_state','driver_generation',:generation,
    'transport_cursor',transport_cursor) FROM sync_bindings WHERE ${binding}`, context);
}

function prepareLegacy(db, context) {
  const offset = 1_000_000_000;
  if (!db.prepare("SELECT 1 FROM storage_metadata WHERE key='legacy_push_projected_v1'").get()) {
    transaction(db, () => {
      if (db.prepare("SELECT MAX(id) AS id FROM messages WHERE team=?").get(context.team).id >= offset) {
        throw new Error("legacy message IDs exceed the projection offset");
      }
      statements(db, query.legacyProjection, { ...context, legacyOffset: offset });
    });
  }
  const old = db.prepare("SELECT 1 FROM events WHERE team=? AND seq<0 LIMIT 1").get(context.team);
  if (old) statements(db, query.legacyRewind, context);
}

async function prepare(db, context, [policy], limit) {
  limit = Number(limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || policy?.type !== "sync_prepare" ||
      policy.envelope_v !== 1 || !["none", "age-v1"].includes(policy.cipher) ||
      typeof policy.allow_new !== "boolean" || !Number.isSafeInteger(policy.max_blob_bytes)) {
    throw new Error("invalid SQLite prepare input");
  }
  prepareLegacy(db, context);
  const pending = jsonRows(db, query.pendingReservations,
    { ...context, limit, allow_new: Number(policy.allow_new) }).filter((row) => row.reserved === null);
  const requests = pending.map((row) => ({
    type: "sync_seal", envelope_v: 1, cipher: policy.cipher, key_id: policy.key_id,
    recipients: policy.recipients, max_blob_bytes: policy.max_blob_bytes,
    wire_id: randomUUID(), team_id: context.remote, protocol_version: context.protocol,
    projection: { body: row.body, from_agent: row.from_agent, to_agent: row.to_agent,
      created_at: row.at.replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})Z$/u, "$1.000000Z") },
  }));
  let sealed = [];
  function commit() {
    if (sealed.length === 0) return;
    transaction(db, () => {
      for (const record of sealed) statements(db, query.reserve, record);
    });
    sealed = [];
  }
  let failure;
  await runSealBatch(requests, { onResult(result) {
    if (result.status !== "ok") { failure = result.state ?? result.status; return; }
    if (process.env.AGMSG_SYNC_TEST_ABORT_AFTER_SEAL === "1") {
      throw new Error("aborted after SQLite sealing");
    }
    const row = pending[result.index];
    sealed.push({ ...context, position: BigInt(row.local_position), local_id: row.local_id,
      wire: requests[result.index].wire_id, cipher: result.envelope.cipher,
      keyId: result.envelope.key_id, blob: result.envelope.blob });
    if (sealed.length >= 50) commit();
  } });
  commit();
  if (failure) throw new Error(`SQLite cipher helper did not seal a message (${failure})`);
  return [...state(db, context), ...jsonRows(db, query.pushCandidates, { ...context, limit })];
}

function reconcile(db, context, acks) {
  if (!acks.length || acks.some((ack) => ack.type !== "sync_push_ack" ||
      !wireId.test(ack.id) || !/^-?\d+$/u.test(ack.local_position) ||
      !sequence.test(ack.server_seq) || !["stored", "duplicate"].includes(ack.disposition))) {
    throw new Error("invalid SQLite acknowledgements");
  }
  transaction(db, () => statements(db, query.reconcile, { ...context, count: acks.length,
    acks: JSON.stringify(acks) }));
  return jsonRows(db, `SELECT json_object('type','sync_reconcile_result','push_cursor',
    CAST(push_cursor AS TEXT)) FROM sync_bindings WHERE ${binding}`, context);
}

function apply(db, context, input) {
  const cursor = input.at(-1);
  if (cursor?.type !== "sync_pull_cursor" || !sequence.test(cursor.next_after)) {
    throw new Error("invalid SQLite pull cursor");
  }
  const wires = [];
  transaction(db, () => {
    for (const record of input.slice(0, -1)) {
      const { envelope, projection, status } = record;
      if (record.type !== "sync_pull_message" || !wireId.test(record.id) ||
          !sequence.test(record.server_seq) || !statuses.has(status) || !Number.isInteger(envelope?.v)) {
        throw new Error("invalid SQLite pull message");
      }
      const values = { ...context, wire: record.id, seq: record.server_seq,
        received: record.server_received_at, version: envelope.v, cipher: envelope.cipher,
        keyId: envelope.key_id ?? null, key_id: envelope.key_id ?? "", blob: envelope.blob,
        status, policy: record.policy_revision ?? "", local_rev: record.local_security_revision ?? "",
        reason: record.reason ?? "" };
      statements(db, query.pullEnvelope, values);
      wires.push(record.id);
      if (status !== "importable") continue;
      if (projection?.kind) {
        if (!["member_joined", "member_left", "member_renamed", "key_rotated"].includes(projection.kind)) {
          throw new Error("invalid SQLite pull projection kind");
        }
        statements(db, `UPDATE sync_quarantine SET status='imported'
          WHERE server_instance_id=:server AND remote_team_id=:remote AND protocol_version=:protocol
          AND wire_id=:wire AND server_seq=:seq AND status='importable'`, values);
        continue;
      }
      if (!projection?.from_agent || !projection.to_agent || !projection.body || !projection.created_at) {
        throw new Error("missing SQLite pull message projection");
      }
      statements(db, query.pullMessage, { ...values, local_id: uuid7(), from: projection.from_agent,
        to: projection.to_agent, body: projection.body, at: projection.created_at });
    }
    statements(db, `UPDATE sync_bindings SET transport_cursor=:next WHERE ${binding}`,
      { ...context, next: cursor.next_after });
  });
  const { n } = db.prepare(`SELECT
    (SELECT COUNT(*) FROM sync_quarantine WHERE server_instance_id=:server AND remote_team_id=:remote
      AND protocol_version=:protocol AND status='corrupt_state') +
    (SELECT COUNT(*) FROM sync_conflicts WHERE server_instance_id=:server AND remote_team_id=:remote
      AND protocol_version=:protocol) AS n`).get({ server: context.server, remote: context.remote, protocol: context.protocol });
  return [{ type: "sync_apply_result", transport_cursor: cursor.next_after, corrupt_count: n },
    ...(wires.length ? jsonRows(db, query.pullOutcomes, { ...context, wires: JSON.stringify(wires) }) : [])];
}

function reprocess(db, context, limit, after) {
  limit = Number(limit);
  const [seq, wire, extra] = after?.split(":") ?? [];
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000 ||
      (after && (!sequence.test(seq) || !wireId.test(wire) || extra !== undefined))) {
    throw new Error("invalid SQLite reprocess page");
  }
  return [...state(db, context), ...jsonRows(db, query.reprocess,
    { ...context, limit, after_seq: seq ? BigInt(seq) : null, after_wire: wire ?? null })];
}

function decimal(value) {
  if (typeof value !== "string" || !sequence.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new Error("invalid SQLite sync sequence");
  }
  return BigInt(value);
}

function readContext(context, record, expectedType) {
  if (record?.type !== expectedType) throw new Error("invalid SQLite read-state context");
  const floor = decimal(record.min_available_seq);
  const current = decimal(record.current_seq);
  if (floor > current) throw new Error("invalid SQLite read-state floor");
  return { ...context, floor, current };
}

function readPrepare(db, context, [record]) {
  const values = readContext(context, record, "sync_read_context");
  if (!Array.isArray(record.members) || record.members.length > 1000 ||
      record.members.some((member) => !memberId.test(member.member_id) || !member.name) ||
      !Array.isArray(record.local_agents) || record.local_agents.length > 1000 ||
      record.local_agents.some((agent) => typeof agent !== "string" || !agent)) {
    throw new Error("invalid SQLite read-state roster");
  }
  transaction(db, () => statements(db, query.readPrepare, { ...values,
    members: JSON.stringify(record.members), localAgents: JSON.stringify(record.local_agents) }));
  return [...jsonRows(db, query.readPrepared, values), ...jsonRows(db, query.readBlocked, values)];
}

function readBlock(db, context, [record], block) {
  const member = record?.member_id;
  const reason = block ? "read-state-limit-exceeded" : null;
  if (!memberId.test(member) || record.type !== (block ? "sync_read_block" : "sync_read_unblock") ||
      (block && record.reason !== reason)) throw new Error("invalid SQLite read-state block");
  transaction(db, () => {
    const [result] = statements(db, `UPDATE sync_read_members SET blocked_reason=:reason
      WHERE ${binding} AND member_id=:member AND active=1`, { ...context, member, reason });
    if (result.changes !== 1) throw new Error("read-state member is not active");
  });
  return [block ? { type: "sync_read_blocked", member_id: member, reason }
    : { type: "sync_read_unblocked", member_id: member }];
}

function readApply(db, context, [snapshot, ...records]) {
  const values = readContext(context, snapshot, "sync_read_snapshot");
  transaction(db, () => {
    for (const record of records) {
      const member = record.member_id;
      if (!memberId.test(member) || !statements(db, `SELECT 1 FROM sync_read_members
        WHERE ${binding} AND member_id=:member AND active=1`, { ...values, member }, true)[0].length) {
        throw new Error("invalid SQLite read-state member");
      }
      if (record.type === "sync_read_frontier") {
        const seq = decimal(record.server_seq);
        if (seq > values.current) throw new Error("SQLite read frontier exceeds the current sequence");
        statements(db, `UPDATE sync_read_members SET remote_server_seq=
          CAST(MAX(CAST(remote_server_seq AS INTEGER),:seq) AS TEXT)
          WHERE ${binding} AND member_id=:member AND active=1`, { ...values, member, seq });
      } else if (record.type === "sync_read_exact" && wireId.test(record.wire_id)) {
        statements(db, `INSERT OR IGNORE INTO sync_read_remote_exact
          VALUES(:team,:server,:remote,:protocol,:generation,:member,:wire)`,
        { ...values, member, wire: record.wire_id });
      } else {
        throw new Error("invalid SQLite read-state update");
      }
    }
    statements(db, query.readApply, values);
  });
  return jsonRows(db, `SELECT json_object('type','sync_read_apply_result','min_available_seq',
    MAX(min_available_seq),'member_count',COUNT(*)) FROM sync_read_members
    WHERE ${binding} AND active=1`, values);
}

function resyncStatus(path, context, floor) {
  decimal(floor);
  if (!existsSync(path)) throw new Error("SQLite sync store does not exist");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const generation = db.prepare("SELECT generation FROM sync_store_metadata WHERE singleton=1").get()?.generation;
    if (!generation) throw new Error("SQLite sync generation is missing");
    const cursor = db.prepare(`SELECT transport_cursor FROM sync_bindings WHERE ${binding}`)
      .get({ ...context, generation });
    if (!cursor) throw new Error("SQLite sync binding is missing");
    const audit = db.prepare(`SELECT expected_transport_cursor,accepted_floor,gap_start,gap_end,reason
      FROM sync_resync_audits WHERE ${binding} AND accepted_floor=:floor`)
      .get({ ...context, generation, floor });
    return [{ type: "sync_resync_status", driver_generation: generation,
      transport_cursor: cursor.transport_cursor, audit: audit ?? null }];
  } finally { db.close(); }
}

function resync(db, context, [record]) {
  const reason = "retention-gap-accepted";
  if (record?.type !== "sync_resync" || record.reason !== reason ||
      Object.keys(record).length !== 5) throw new Error("invalid SQLite resync input");
  const expected = record.expected_transport_cursor;
  const floor = record.min_available_seq;
  if (decimal(expected) >= decimal(floor) || decimal(floor) > decimal(record.current_seq)) {
    throw new Error("invalid SQLite resync gap");
  }
  const gapStart = String(decimal(expected) + 1n);
  const values = { ...context, expected, floor, gapStart, reason };
  transaction(db, () => {
    const [updated] = statements(db, `UPDATE sync_bindings SET transport_cursor=:floor
      WHERE ${binding} AND transport_cursor=:expected`, values);
    if (updated.changes !== 1) throw new Error("SQLite resync transport cursor changed");
    statements(db, `INSERT INTO sync_resync_audits
      VALUES(:team,:server,:remote,:protocol,:generation,:expected,:floor,:gapStart,:floor,:reason,
        strftime('%Y-%m-%dT%H:%M:%fZ','now'))`, values);
  });
  return [{ type: "sync_resync_result", driver_generation: context.generation,
    expected_transport_cursor: expected, transport_cursor: floor,
    accepted_floor: floor, gap_start: gapStart, gap_end: floor, reason }];
}

export function syncSQLite(path, operation, config, input, [arg, after]) {
  if (operation === "capabilities") {
    return [{ type: "sync_driver_capabilities", capabilities: ["stage1-sync", "stage1-resync", "stage2-read-state"] }];
  }
  const bindingContext = { team: config.local_team, server: config.server_instance_id,
    remote: config.remote_team_id, protocol: config.protocol_version };
  if (operation === "resync-status") return resyncStatus(path, bindingContext, arg);
  return useSQLite(path, (db) => {
    const context = { ...bindingContext, generation: syncSchema(db) };
    if (operation !== "resync" && !db.prepare(`SELECT 1 FROM sync_bindings WHERE ${binding}`).get(context)) {
      statements(db, ensureBinding, context);
    }
    switch (operation) {
      case "prepare": return prepare(db, context, input, arg);
      case "reconcile": return reconcile(db, context, input);
      case "apply": return apply(db, context, input);
      case "reprocess": return reprocess(db, context, arg, after);
      case "read-prepare": return readPrepare(db, context, input);
      case "read-apply": return readApply(db, context, input);
      case "read-block": return readBlock(db, context, input, true);
      case "read-unblock": return readBlock(db, context, input, false);
      case "resync": return resync(db, context, input);
      default: throw new Error(`unsupported native SQLite operation: ${operation}`);
    }
  });
}
