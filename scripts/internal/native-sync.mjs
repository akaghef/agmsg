import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { now, optionalText, skillRoot, uuid7, withDirectoryLock, writeAtomic } from "./native-files.mjs";
import { projectRoster } from "./native-sqlite.mjs";
import { syncRoster } from "./roster-sync.mjs";

export function initializeNativeSync(team, command) {
  process.env.SKILL_DIR ??= skillRoot;
  const root = process.env.AGMSG_SYNC_CONNECTION_DIR ?? process.env.SKILL_DIR;
  process.env.AGMSG_SYNC_STORAGE_DIR ??= process.env.AGMSG_STORAGE_PATH || join(root, "db");
  process.env.AGMSG_SYNC_TRUST_DIR ??= join(root, "run", "remote-trust");
  if (command === "run") {
    // The shell launcher already redirects stdout into the log.
    if (!process.env.AGMSG_SYNC_DRIVER) {
      process.env.AGMSG_SYNC_LOG_FILE ??= join(root, "run", `remote-sync.${team}.log`);
    }
  }
  if (process.platform === "win32" && !process.env.AGMSG_AGE_BIN) {
    const bundled = join(homedir(), "bin", "age.exe");
    if (existsSync(bundled)) process.env.AGMSG_AGE_BIN = bundled;
  }
}

export function claimNativeEngine(team) {
  const root = process.env.AGMSG_SYNC_CONNECTION_DIR ?? process.env.SKILL_DIR;
  const run = join(root, "run");
  mkdirSync(run, { recursive: true });
  // A lock in its own file avoids blocking message commits. SQLite uses OS
  // file locks, so this also covers simultaneous starts from different Windows
  // sessions and is released by the OS if the engine is terminated.
  const lock = new DatabaseSync(join(run, `remote-sync.${team}.engine-lock.sqlite`));
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");
    if (!process.env.AGMSG_SYNC_DRIVER) {
      writeAtomic(join(run, `remote-sync.${team}.win.pid`), `${process.pid}\n`);
    }
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) {
      process.stdout.write(`Sync engine already running for ${team}.\n`);
      return undefined;
    }
    throw error;
  }
  return () => lock.close();
}

export function nativeRoster(operation, path, config, input, limit) {
  const directory = dirname(path);
  const journalPath = join(directory, "roster.jsonl");
  const timeout = 1000 * Number(process.env.AGMSG_LOCK_SECONDS || 10);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("invalid registry lock timeout");
  return withDirectoryLock(join(directory, ".config.lock"), () => {
    const prior = optionalText(path);
    if (prior === undefined) throw new Error("local roster config is missing");
    const local = JSON.parse(prior);
    if (!existsSync(journalPath) && local.team_id) {
      const at = now();
      const records = Object.entries(local.agents ?? {}).sort(([left], [right]) =>
        Buffer.compare(Buffer.from(left), Buffer.from(right))).flatMap(([name, member]) =>
        member?.member_id ? [{ type: "member_joined", id: uuid7(), name, member_id: member.member_id, at }] : []);
      writeAtomic(journalPath, records.map((record) => JSON.stringify(record)).join("\n"));
    }
    const result = syncRoster(operation, path, config.server_instance_id, config.remote_team_id,
      config.protocol_version, limit, input);
    if (operation !== "prepare") {
      const projected = projectRoster(optionalText(journalPath) ?? "", prior);
      const [updated] = Object.values(projected);
      if (JSON.stringify(local) !== updated) writeAtomic(path, `${updated}\n`);
    }
    return result;
  }, timeout);
}
