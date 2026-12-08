#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkInbox } from "./internal/native-check-inbox.mjs";
import { now, optionalText, skillRoot, teamPath, uuid7 } from "./internal/native-files.mjs";
import { storageFor } from "./internal/native-storage.mjs";

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function journal(message) {
  // Preserve the existing journal writer and its cross-process append lock.
  const { id, team, from, to, body } = message;
  spawnSync(process.env.AGMSG_PYTHON_BIN || (process.platform === "win32" ? "python" : "python3"), [
    join(skillRoot, "scripts", "lib", "send-journal.py"), id, team, from, to,
    process.env.AGMSG_SEND_REALM || "local", process.env.AGMSG_SEND_KIND || "message",
    process.env.AGMSG_SEND_THREAD || "", String(process.pid), String(process.ppid),
  ], { input: body, stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
    timeout: 300, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
}

async function send(team, from, to, body, force) {
  if (!from || !to || !body) throw new Error("Usage: send <team> <from> <to> <message> [--force]");
  if (force !== "--force") {
    const config = optionalText(teamPath(team, skillRoot));
    if (config === undefined) throw new Error(`team '${team}' has no registered agents — cannot send as from '${from}' (use --force to bypass).`);
    const agents = JSON.parse(config).agents ?? {};
    for (const [role, name] of [["from", from], ["to", to]]) {
      if (!Object.hasOwn(agents, name) || agents[name] === null || agents[name] === "") {
        throw new Error(`${role} agent '${name}' is not registered in team '${team}' (registered: ${Object.keys(agents).join(", ") || "none"}). Use --force to bypass.`);
      }
    }
  }
  const message = { id: uuid7(), team, from, to, body, at: now() };
  await storageFor(team).send(message);
  journal(message);
  process.stdout.write(`Sent to ${to} in team ${team}\n`);
}

async function inbox(team, agent, mode, ids) {
  if (!team || !agent) throw new Error("Usage: inbox <team> <agent> [--quiet|--peek-json|--ack <id> ...]");
  const store = storageFor(team);
  if (mode === "--ack") {
    if (!ids.length) return;
    await store.ack(agent, ids);
    process.stdout.write("ok\n");
    return;
  }
  const records = await store.unread(agent);
  if (mode === "--peek-json") {
    for (const record of records) emit(record);
    return;
  }
  if (!records.length) {
    if (mode !== "--quiet") process.stdout.write("No new messages.\n");
    return;
  }
  process.stdout.write(`${records.length} new message(s):\n\n` +
    records.map(formatMessage).join("\n") + "\n\n");
  await markBarrier();
  try { await store.ack(agent, records.map((record) => record.id)); }
  catch { /* Display succeeded. The unread messages are eligible for retry. */ }
}

export function formatMessage({ from, at, body }) {
  return `  [${at}] ${from}: ${body.replaceAll("\n", "\\n").replaceAll("\t", "\\t")}`;
}

export async function markBarrier() {
  const marker = process.env.AGMSG_TEST_MARK_BARRIER;
  if (!marker) return;
  writeFileSync(`${marker}.reached`, "");
  for (let i = 0; i < 200 && !existsSync(`${marker}.release`); i += 1) {
    await new Promise((resume) => setTimeout(resume, 50));
  }
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === "send") await send(...args);
  else if (command === "inbox") await inbox(args[0], args[1], args[2], args.slice(3));
  else if (command === "check-inbox") {
    const output = await checkInbox(args[0], args[1], { formatMessage, markBarrier });
    if (output) emit(output);
  } else throw new Error("Usage: agmsg.mjs send|inbox|check-inbox ...");
} catch (error) {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exitCode = error.exitCode ?? 1;
}
