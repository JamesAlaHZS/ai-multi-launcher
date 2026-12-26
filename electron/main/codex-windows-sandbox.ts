import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { parse } from "smol-toml";
import type { ProfileRecord } from "../../src/shared/types.js";
import { createCodexConfigBackup } from "./codex-config.js";
import { getRuntimePlatform } from "./paths.js";

const run = promisify(execFile);

// Probe the registered desktop's own CLI, never a command from a profile or PATH.
// A successful command alone is insufficient: older builds can fall back to another sandbox.
async function probeMxc(cli: string): Promise<boolean> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "launcher-mxc-"));
  try {
    const { stdout } = await run(cli, [
      "sandbox", "--enable", "prefer_mxc", "--enable", "windows_sandbox_service", "--",
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"), "/d", "/c", "echo MXC_OK"
    ], {
      cwd: dir, windowsHide: true, timeout: 10000,
      env: { ...process.env, CODEX_HOME: dir }
    });
    if (stdout.trim() !== "MXC_OK") return false;
    const logs = path.join(dir, ".sandbox");
    for (const name of await fs.readdir(logs)) {
      if (!/^sandbox.*\.log$/.test(name)) continue;
      const log = await fs.readFile(path.join(logs, name), "utf8");
      if (/MXC pid=\d+ phase=finished outcome=Exited\(0\)/.test(log)) return true;
    }
    return false;
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
}

export function withMxcPreference(source: string): string {
  const text = source.replace(/^\uFEFF/, "");
  const doc = parse(text);
  const features = doc.features;
  if (features !== undefined && (!features || typeof features !== "object" ||
    Array.isArray(features) || Object.hasOwn(features, "prefer_mxc"))) return source;
  const windows = doc.windows;
  if (windows && typeof windows === "object" && "sandbox" in windows &&
    windows.sandbox !== "elevated") return source;

  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const key = "prefer_mxc = true";
  const table = /^[ \t]*\[[ \t]*(?:features|"features"|'features')[ \t]*\][ \t]*(?:#.*)?(?=\r?$)/m;
  const updated = features === undefined
    ? source + (source && !source.endsWith("\n") ? nl : "") + "[features]" + nl + key + nl
    : source.replace(table, (header) => header + nl + key);
  if (updated === source) return source;
  // Refuse ambiguous headers in multiline strings or any unrelated semantic change.
  doc.features = Object.assign(Object.create(null), features, { prefer_mxc: true });
  return isDeepStrictEqual(parse(updated.replace(/^\uFEFF/, "")), doc) ? updated : source;
}

export async function ensureCodexWindowsSandbox(
  profile: ProfileRecord, registeredGui: string, probe = probeMxc
): Promise<string> {
  if (getRuntimePlatform() !== "win32" || profile.engine !== "codex" ||
    profile.status !== "active" || profile.useDefaultHome) return "skipped";
  const file = path.join(profile.paths.profileHome, "config.toml");
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) return "linked-config";
  const source = await fs.readFile(file, "utf8");
  const updated = withMxcPreference(source);
  if (source === updated) return "unchanged";
  const cli = path.join(path.dirname(registeredGui), "resources", "codex.exe");
  if (!(await probe(cli))) return "unavailable";
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(tmp, updated, { flag: "wx", mode: 0o600 });
    if (await fs.readFile(file, "utf8") !== source) return "concurrent-edit";
    await createCodexConfigBackup(profile, file);
    await fs.rename(tmp, file);
    return "enabled";
  } finally {
    await fs.unlink(tmp).catch(() => undefined);
  }
}
