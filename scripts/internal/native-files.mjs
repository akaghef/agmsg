import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const skillRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export function optionalText(path) {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

export function writeAtomic(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, value, { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}

export async function withDirectoryLock(path, operation, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try { mkdirSync(path); break; }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (performance.now() >= deadline) {
        throw Object.assign(new Error(`timed out acquiring lock for ${path}`), { retryable: true });
      }
      await delay(10);
    }
  }
  try { return await operation(); }
  finally { rmdirSync(path); }
}

export function uuid7() {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function now() {
  return new Date().toISOString().replace(/\.\d{3}Z$/u, "Z");
}

export function teamPath(team, root) {
  if (!team || team.startsWith("-") || team === "." || team === ".." ||
      /[\/\\\u0000-\u001f\u007f]/u.test(team)) throw new Error("invalid team name");
  if (process.platform === "win32" && /[<>:"|?*]|[ .]$/u.test(team)) throw new Error("invalid Windows team name");
  return join(root, "teams", team, "config.json");
}
