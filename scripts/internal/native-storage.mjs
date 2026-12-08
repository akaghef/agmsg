import { existsSync, mkdirSync, closeSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { appendRecord, readRecords, syncJsonl } from "./jsonl-sync.mjs";
import { now, optionalText, skillRoot, teamPath, uuid7, withDirectoryLock, writeAtomic } from "./native-files.mjs";
import { ackSQLite, sendSQLite, syncSQLite, unreadSQLite } from "./native-sqlite.mjs";

export function storageFor(team, root = skillRoot, storageRoot = process.env.AGMSG_STORAGE_PATH || join(root, "db")) {
  const config = JSON.parse(optionalText(teamPath(team, root)) ?? "{}");
  const settings = process.env.AGMSG_CONFIG || join(homedir(), ".agents", "agmsg", "config.json");
  const driver = process.env.AGMSG_STORAGE_DRIVER ||
    JSON.parse(optionalText(settings) ?? "{}").storage || "sqlite";
  const partition = config.drivers?.partition || "shared";
  if (!["sqlite", "jsonl"].includes(driver)) throw new Error(`unsupported native storage driver: ${driver}`);
  if (!["shared", "per-team"].includes(partition)) throw new Error(`unsupported native partition: ${partition}`);
  const directory = partition === "per-team" ? join(storageRoot, "teams", team) : storageRoot;
  return driver === "sqlite" ? {
    send: (message) => sendSQLite(join(directory, "messages.db"), message),
    unread: (agent) => unreadSQLite(join(directory, "messages.db"), team, agent),
    ack: (agent, ids) => ackSQLite(join(directory, "messages.db"), team, agent, ids),
    sync: (operation, config, input, extra) => syncSQLite(join(directory, "messages.db"), operation, config, input, extra),
  } : jsonlStorage(directory, team);
}

function logicalEvents(path) {
  return readRecords(path).flatMap(({ value }) => value.type === "sync_pull_commit"
    ? (value.messages ?? []).filter((message) => message.status === "imported" && message.local_event)
      .map((message) => message.local_event)
    : [value]);
}

function pair(team, agent) {
  return `${team}\t${agent}`;
}

function jsonlStorage(directory, team) {
  const log = join(directory, "events.jsonl");
  const cursorsPath = join(directory, "read-cursors.tsv");
  const marker = join(directory, ".read-cursor-v1");
  const lockBudget = 10 * Number(process.env.AGMSG_JSONL_LOCK_TRIES || 1000);
  const cursors = () => new Map((optionalText(cursorsPath) ?? "").split(/\r?\n/u).filter(Boolean)
    .map((row) => [row.slice(0, row.lastIndexOf("\t")), Number(row.slice(row.lastIndexOf("\t") + 1))]));
  const saveCursors = (values) => writeAtomic(cursorsPath,
    Array.from(values, ([key, position]) => `${key}\t${position}\n`).join(""));

  async function run(operation, create = true) {
    if (!create && !existsSync(log)) return [];
    mkdirSync(directory, { recursive: true });
    return withDirectoryLock(`${log}.lock`, async () => {
      closeSync(openSync(log, "a", 0o600));
      if (!existsSync(marker)) {
        await withDirectoryLock(`${marker}.lock`, () => {
          if (existsSync(marker)) return;
          const messages = logicalEvents(log).filter((event) => event.type === "message_sent");
          saveCursors(new Map(messages.map((event) => [pair(event.team, event.to), messages.length])));
          writeAtomic(marker, "");
        }, lockBudget);
      }
      return operation();
    }, lockBudget);
  }

  function snapshot(agent) {
    const events = logicalEvents(log);
    return {
      messages: events.filter((event) => event.type === "message_sent"),
      read: new Set(events.filter((event) => event.type === "message_read" &&
        event.team === team && event.agent === agent).map((event) => event.msg_id)),
      positions: cursors(),
    };
  }

  function isUnread(message, agent, index, read, cursor) {
    return index >= cursor && message.team === team && message.to === agent && !read.has(message.id);
  }

  return {
    send: (message) => run(() => appendRecord(log, { type: "message_sent", ...message })),
    unread: (agent) => run(() => {
      const { messages, read, positions } = snapshot(agent);
      const cursor = positions.get(pair(team, agent)) ?? 0;
      return messages.filter((message, index) => isUnread(message, agent, index, read, cursor));
    }, false),
    ack: (agent, ids) => run(() => {
      const { messages, read, positions } = snapshot(agent);
      const key = pair(team, agent);
      const cursor = positions.get(key) ?? 0;
      const addressed = new Set(messages.filter((item) => item.team === team && item.to === agent).map((item) => item.id));
      for (const id of ids) {
        if (read.has(id) || !addressed.has(id)) continue;
        appendRecord(log, { type: "message_read", id: uuid7(), team, agent, msg_id: id, at: now() });
        read.add(id);
      }
      const first = messages.findIndex((item, index) => isUnread(item, agent, index, read, cursor));
      positions.set(key, Math.max(cursor, first < 0 ? messages.length : first));
      saveCursors(positions);
    }, false),
    sync: (operation, config, input, extra) => {
      if (operation === "capabilities") return [{ type: "sync_driver_capabilities", capabilities: ["stage1-sync"] }];
      return run(() => syncJsonl(operation, log, team, config.server_instance_id, config.remote_team_id,
        config.protocol_version, extra[0], extra[1], input.map((record) => JSON.stringify(record)).join("\n")));
    },
  };
}
