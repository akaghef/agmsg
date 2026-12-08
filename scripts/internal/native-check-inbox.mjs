import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { optionalText, skillRoot, teamPath } from "./native-files.mjs";
import { storageFor } from "./native-storage.mjs";

const hookTypes = new Set(["claude-code", "codex"]);

function encode(value) {
  return [...Buffer.from(value)].map((byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9._-]/u.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
}

function readInput() {
  if (process.stdin.isTTY) return Promise.resolve({});
  return new Promise((done) => {
    let content = "";
    const finish = () => {
      clearTimeout(timer);
      process.stdin.off("data", append);
      process.stdin.off("end", finish);
      process.stdin.off("error", finish);
      process.stdin.pause();
      try { done(JSON.parse(content) ?? {}); }
      catch { done({}); }
    };
    function append(chunk) {
      content += chunk;
      // Hook envelopes include metadata. Refuse oversized input.
      if (content.length > 1024 * 1024) { content = ""; finish(); }
    }
    const seconds = Number(process.env.AGMSG_HOOK_STDIN_TIMEOUT || 2);
    const timer = setTimeout(finish, (Number.isFinite(seconds) && seconds > 0 ? seconds : 2) * 1000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", append);
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
  });
}

function roleFields(path) {
  const text = optionalText(path);
  return Object.fromEntries((text ?? "").split(/\r?\n/u).flatMap((line) => {
    const index = line.indexOf("=");
    return index > 0 ? [[line.slice(0, index), line.slice(index + 1)]] : [];
  }));
}

function normalizedPath(value) {
  let path = value.replaceAll("\\", "/").replace(/^\/([A-Za-z])(?=\/|$)/u, "$1:");
  if (process.platform === "win32" && /^[A-Za-z]:/u.test(path)) path = path.toLowerCase();
  return path.replace(/\/+$/u, "");
}

function projectPath(path) {
  try { return normalizedPath(realpathSync(path)); }
  catch { return normalizedPath(resolve(path)); }
}

function gitMainProject(path) {
  const git = spawnSync("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8", windowsHide: true, timeout: 1500 });
  const directory = git.status === 0 ? git.stdout.trim() : "";
  return directory && projectPath(dirname(directory));
}

function claudeOwner(session) {
  if (/\.\d+$/u.test(session)) return session;
  if (process.env.AGMSG_AGENT_PID !== undefined) {
    return /^\d+$/u.test(process.env.AGMSG_AGENT_PID) ? `${session}.${process.env.AGMSG_AGENT_PID}` : session;
  }
  if (process.platform !== "win32") return session;
  // Start at this process's parent. A matching bare session must not let a
  // second Claude process resumed from the same transcript claim the role.
  const code = `$p=${process.ppid}; for($i=0; $p -and $i -lt 20; $i++){
    $x=Get-CimInstance Win32_Process -Filter "ProcessId=$p"
    if(!$x){break}
    if($x.Name -eq 'claude.exe' -or ($x.Name -eq 'node.exe' -and $x.CommandLine -match 'claude-code[\\\\/]cli\\.js')){
      [Console]::Write($p); break
    }; $p=$x.ParentProcessId
  }`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(code, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true, timeout: 2500 });
  const pid = result.stdout?.trim();
  return /^\d+$/u.test(pid ?? "") ? `${session}.${pid}` : session;
}

function activeRole(run, path, type, session, owner) {
  const role = roleFields(path);
  if (!role.team || !role.agent || !role.project || role.type !== type ||
      role.session !== session || role.owner !== owner) return undefined;
  const suffix = `${encode(role.team)}__${encode(role.agent)}`;
  if (path !== join(run, `role-active.${suffix}`) ||
      optionalText(join(run, `actas.${suffix}.session`))?.split(/\r?\n/u)[0] !== owner) return undefined;
  const roster = JSON.parse(optionalText(teamPath(role.team, skillRoot)) ?? "{}");
  const agent = Object.hasOwn(roster.agents ?? {}, role.agent) ? roster.agents[role.agent] : undefined;
  if (!agent || !(agent.registrations ?? [agent]).some((registration) => registration.type === type &&
      typeof registration.project === "string" && normalizedPath(registration.project) === normalizedPath(role.project))) {
    return undefined;
  }
  return { ...role, path };
}

function cooldown() {
  const config = optionalText(join(skillRoot, "db", "config.yaml")) ?? "";
  const section = (key) => config.match(new RegExp(`^${key}:.*(?:\\r?\\n[ #].*)*`, "m"))?.[0] ?? "";
  const value = (name, key) => section(name).match(new RegExp(`^  ${key}:\\s*([^\\r\\n#]+)`, "m"))?.[1]?.trim();
  const interval = value("delivery", "turn.check_interval") ?? value("hook", "check_interval");
  return /^\d+$/u.test(interval ?? "") ? Number(interval) : 60;
}

export async function checkInbox(type, project, { formatMessage, markBarrier }) {
  if (!hookTypes.has(type) || !project) throw new Error("Usage: check-inbox <claude-code|codex> <project_path>");
  const input = await readInput();
  if (input.stop_hook_active === true) return;
  const raw = type === "codex" ? process.env.CODEX_THREAD_ID :
    (input.session_id ?? input.sessionId ?? process.env.CLAUDE_SESSION_ID);
  if (typeof raw !== "string" || !raw) return;
  const run = join(skillRoot, "run");
  let names;
  try {
    names = readdirSync(run, { withFileTypes: true }).filter((entry) =>
      entry.isFile() && entry.name.startsWith("role-active.")).map((entry) => entry.name).sort();
  }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!names.length) return;
  const session = type === "codex" ? raw : raw.replace(/\.\d+$/u, "");
  const paths = names.map((name) => join(run, name)).filter((path) => {
    const fields = roleFields(path);
    return fields.type === type && fields.session === session;
  });
  if (!paths.length) return;
  const owner = type === "codex" ? raw : claudeOwner(raw);
  const roles = paths.map((path) => activeRole(run, path, type, session, owner)).filter(Boolean);
  const current = projectPath(project);
  const exact = process.env.AGMSG_RESOLVE_PROJECT === "0";
  const ancestors = roles.filter((role) => {
    const target = projectPath(role.project);
    return target === current || (!exact && current.startsWith(`${target}/`));
  }).map((role) => projectPath(role.project)).sort((a, b) => b.length - a.length);
  const root = ancestors[0] ?? (!exact && roles.length ? gitMainProject(project) : undefined);
  const selected = roles.filter((role) => projectPath(role.project) === root);
  if (!selected.length) return;
  const status = (message) => type === "codex" ? { continue: true, systemMessage: `agmsg: ${message}` } : undefined;
  const marker = join(run, `.lastcheck-${encode(`${type}.${owner}`)}`);
  try {
    if (Date.now() - statSync(marker).mtimeMs < cooldown() * 1000) return status("check skipped (cooldown)");
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  mkdirSync(run, { recursive: true });
  writeFileSync(marker, "");
  const output = [];
  for (const { path, team, agent } of selected) {
    try {
      if (!activeRole(run, path, type, session, owner)) continue;
      const store = storageFor(team);
      const records = await store.unread(agent);
      if (!records.length || !activeRole(run, path, type, session, owner)) continue;
      output.push(`${records.length} new message(s) in ${team}:\n${records.map(formatMessage).join("\n")}`);
      await markBarrier();
      try { await store.ack(agent, records.map((record) => record.id)); }
      catch { /* Delivery still has the snapshot. Leave failed acknowledgements for retry. */ }
    } catch (error) {
      if (!output.length) throw error;
      output.push(`agmsg: this poll stopped early — team '${team}' could not be read.\n` +
        "agmsg: teams after it were not checked; their messages stay unread and will be offered again.");
      break;
    }
  }
  return output.length ? { decision: "block", reason: output.join("\n\n") } : status("no new messages");
}
