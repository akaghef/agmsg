import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { storageFor } from "../scripts/internal/native-storage.mjs";
import { nativeRoster } from "../scripts/internal/native-sync.mjs";

const scripts = fileURLToPath(new URL("../scripts/", import.meta.url));
const team = "sample";
const config = { local_team: team, server_instance_id: "01890f97-1f00-7123-8abc-012345678900", protocol_version: 1,
  remote_team_id: "01890f97-1f00-7123-8abc-012345678901" };
const member = "01890f97-1f00-7123-8abc-012345678902";
const profile = { type: "sync_prepare", envelope_v: 1, cipher: "none", key_id: null,
  recipients: [], max_blob_bytes: 8192, allow_new: true };
const at = "2026-12-08T04:00:00.000000Z";
const from = "Alice";
const to = "Bob";
const body = "Japanese 日本語, apostrophe ' and backslash \\ with\na newline";

function fixture(t, driver, copyScripts = false) {
  const root = mkdtempSync(join(tmpdir(), "agmsg-native-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const roster = join(root, "teams", team, "config.json");
  mkdirSync(dirname(roster), { recursive: true });
  const project = join(root, "project");
  mkdirSync(project);
  writeFileSync(roster, JSON.stringify({ name: team, team_id: config.remote_team_id,
    drivers: { partition: "per-team" },
    agents: { [from]: { member_id: member }, [to]: { registrations: [{ type: "codex", project }] } } }));
  if (copyScripts) cpSync(scripts, join(root, "scripts"), { recursive: true });
  const settings = join(root, "driver.json");
  writeFileSync(settings, JSON.stringify({ storage: driver }));
  const previous = process.env.AGMSG_CONFIG;
  process.env.AGMSG_CONFIG = settings;
  t.after(() => {
    if (previous === undefined) delete process.env.AGMSG_CONFIG;
    else process.env.AGMSG_CONFIG = previous;
  });
  return { root, roster, project, settings };
}

for (const driver of ["sqlite", "jsonl"]) {
  test(`native ${driver}: send, seal, acknowledge, import twice, and peek / acknowledge only the selected recipient`, async (t) => {
    const { root } = fixture(t, driver);
    const left = storageFor(team, root, join(root, "left"));
    const right = storageFor(team, root, join(root, "right"));
    const id = randomUUID();
    await left.send({ id, team, from, to, body, at });

    const [, candidate] = await left.sync("prepare", config, [profile], ["50"]);
    const [, retry] = await left.sync("prepare", config, [profile], ["50"]);
    assert.deepEqual(candidate, retry);
    const ack = { type: "sync_push_ack", id: candidate.id, local_position: candidate.local_position,
      server_seq: "1", disposition: "stored" };
    await left.sync("reconcile", config, [ack], []);
    assert.equal((await left.sync("prepare", config, [profile], ["50"])).length, 1);

    const pull = [{ type: "sync_pull_message", id: candidate.id, server_seq: "1", server_received_at: at,
      envelope: candidate.envelope, status: "importable",
      projection: { from_agent: from, to_agent: to, body, created_at: at } },
    { type: "sync_pull_cursor", next_after: "1" }];
    assert.equal((await right.sync("apply", config, pull, []))[1].status, "imported");
    await right.sync("apply", config, pull, []);
    const inbox = await right.unread(to);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].body, body);
    await right.ack(from, [inbox[0].id]);
    assert.equal((await right.unread(to)).length, 1);
    await right.ack(to, [inbox[0].id]);
    assert.equal((await right.unread(to)).length, 0);
  });
}

test("native roster projects committed membership through the existing journal", async (t) => {
  const { roster } = fixture(t, "sqlite");
  const [, candidate] = await nativeRoster("prepare", roster, config, [profile], "50");
  assert.equal(candidate.projection.name, from);
  await nativeRoster("reconcile", roster, config, [
    { type: "sync_push_ack", id: candidate.id, local_position: candidate.local_position,
      server_seq: "1", disposition: "stored" },
  ]);
  const [, next] = await nativeRoster("prepare", roster, config, [profile], "50");
  assert.equal(next, undefined);
});

test("native command and stop hook never consume before explicit participation", (t) => {
  const { root, project, settings } = fixture(t, "sqlite", true);
  const thread = "test-thread";
  const run = join(root, "run");
  mkdirSync(run);
  const options = { encoding: "utf8", cwd: project, timeout: 10_000, env: {
    ...process.env, AGMSG_CONFIG: settings, AGMSG_STORAGE_PATH: join(root, "db"),
    CODEX_THREAD_ID: thread, AGMSG_SEND_JOURNAL: join(root, "send-journal.jsonl"),
  } };
  const cli = (args, input = "") => {
    const result = spawnSync(process.execPath, [join(root, "scripts", "agmsg.mjs"), ...args], { ...options, input });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout;
  };
  cli(["send", team, from, to, body]);
  assert.equal(cli(["check-inbox", "codex", "."], "{}"), "");
  const peek = () => cli(["inbox", team, to, "--peek-json"]);
  assert.equal(JSON.parse(peek()).body, body);
  writeFileSync(join(run, `role-active.${team}__${to}`),
    `session=${thread}\nowner=${thread}\nproject=${project}\ntype=codex\nteam=${team}\nagent=${to}\n`);
  assert.equal(cli(["check-inbox", "codex", "."], "{}"), "");
  writeFileSync(join(run, `actas.${team}__${to}.session`), `${thread}\n`);
  assert.equal(cli(["check-inbox", "codex", "."], '{"stop_hook_active":true}'), "");
  const delivery = JSON.parse(cli(["check-inbox", "codex", "."], "{}"));
  assert.equal(delivery.decision, "block");
  assert.match(delivery.reason, /Japanese 日本語/u);
  assert.equal(peek(), "");
});
