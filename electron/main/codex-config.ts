import { parse, stringify } from "smol-toml";
import { isDeepStrictEqual } from "node:util";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { ConfigBackupItem, ProfileRecord } from "../../src/shared/types.js";
import {
  assertDirectoryMatchesEngine,
  readCodexSessionCreatorAccountId
} from "./account-identity.js";
import { copyEntryIfExists, ensureDir, pathExists } from "./fs-utils.js";
import { getDefaultCodexHome } from "./paths.js";

const INHERITED_CODEX_ENTRIES = [
  "AGENTS.md",
  "instructions.md",
  "config.json",
  "mcp.json",
  "skills",
  "plugins"
];

const CODEX_RECONCILED_SQLITE_REL_PATHS = [
  "state_5.sqlite",
  "thread_history_1.sqlite",
  "turn_metadata_1.sqlite",
  path.join("sqlite", "codex.db")
];

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface CodexSessionSyncOptions {
  mode?: "merge" | "replace";
  targetAccountId?: string | null;
  allowCrossAccount?: boolean;
}

export interface CodexSessionSyncResult {
  copiedItems: string[];
  syncedConversations: number;
  skippedForeignConversations: number;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function renderCodexConfigToml(profile: ProfileRecord): string {
  const model = profile.provider.model || "gpt-5.2";
  const effort = profile.provider.reasoningEffort || "medium";
  const lines: string[] = [];

  if (profile.auth.mode === "third_party_responses") {
    lines.push(`model_provider = "proxy"`);
  }
  lines.push(`model = ${tomlString(model)}`);
  lines.push(`model_reasoning_effort = ${tomlString(effort)}`);
  lines.push("");

  if (profile.auth.mode === "third_party_responses") {
    lines.push(
      `[model_providers.proxy]`,
      `name = ${tomlString(profile.provider.displayName || "Proxy")}`,
      `base_url = ${tomlString(profile.provider.baseUrl || "")}`,
      `env_key = ${tomlString(profile.provider.envKeyName)}`,
      `temp_env_key = ${tomlString(profile.provider.envKeyName)}`,
      `wire_api = "responses"`,
      `requires_openai_auth = false`,
      ""
    );
  }

  return `${lines.join("\n")}\n`;
}

export async function writeCodexConfig(
  profile: ProfileRecord,
  options: { preserveExtraSections?: boolean; createBackup?: boolean } = {}
): Promise<string> {
  await ensureDir(profile.paths.profileHome);
  const configPath = path.join(profile.paths.profileHome, "config.toml");

  if (options.createBackup && (await pathExists(configPath))) {
    await createCodexConfigBackup(profile, configPath);
  }

  const generated = renderCodexConfigToml(profile);
  let content = generated;
  if (options.preserveExtraSections && (await pathExists(configPath))) {
    const existing = await fs.readFile(configPath, "utf8");
    content = mergeCodexSettings(existing, generated);
  }
  if (!(await pathExists(configPath)) || (await fs.readFile(configPath, "utf8")) !== content) {
    await fs.writeFile(configPath, content, { encoding: "utf8", mode: 0o600 });
  }
  return configPath;
}

// Only replace the launcher-owned model keys and proxy table. Check the parsed
// result before writing so a multiline string cannot be mistaken for a header.
export function mergeCodexSettings(existing: string, generated: string): string {
  const text = existing.replace(/^\uFEFF/, "");
  const expected = parse(text);
  const managed = parse(generated);
  for (const key of ["model", "model_reasoning_effort", "model_provider"]) {
    delete expected[key];
    if (Object.hasOwn(managed, key)) expected[key] = managed[key];
  }
  const providers = expected.model_providers;
  if (providers && typeof providers === "object" && "proxy" in providers) {
    delete providers.proxy;
    if (!Object.keys(providers).length) delete expected.model_providers;
  }
  if (managed.model_providers) {
    expected.model_providers = Object.assign(Object.create(null), expected.model_providers, managed.model_providers);
  }

  const root: string[] = [];
  const tables: string[] = [];
  let section = false;
  let proxy = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[.+\]\s*(?:#.*)?$/.test(line)) {
      section = true;
      proxy = /^\s*\[\s*model_providers\s*\.\s*proxy\s*\]\s*(?:#.*)?$/.test(line);
    }
    if (proxy || (!section && /^\s*(model|model_reasoning_effort|model_provider)\s*=/.test(line))) continue;
    (section ? tables : root).push(line);
  }
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const [model, proxyTable] = generated.split("\n\n");
  const merged = [model, root.join("\n").trim(), proxyTable, tables.join("\n").trimEnd()]
    .filter(Boolean).join("\n\n").replace(/\n/g, nl) + nl;
  if (!isDeepStrictEqual(parse(merged), expected)) throw new Error("无法安全合并 Codex 配置，已保留原文件。");
  return merged;
}

export async function writeCodexAuth(profile: ProfileRecord, apiKey: string): Promise<string> {
  await ensureDir(profile.paths.profileHome);
  const authPath = path.join(profile.paths.profileHome, "auth.json");
  await fs.writeFile(
    authPath,
    `${JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: apiKey }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 }
  );
  return authPath;
}

export async function inheritDefaultCodexResources(
  profile: ProfileRecord,
  sourceCodexHome = getDefaultCodexHome()
): Promise<string[]> {
  if (
    path.resolve(sourceCodexHome) === path.resolve(profile.paths.profileHome) ||
    !(await pathExists(sourceCodexHome))
  ) {
    return [];
  }
  await assertDirectoryMatchesEngine(sourceCodexHome, "codex");
  await ensureDir(profile.paths.profileHome);
  const copied: string[] = [];
  for (const entry of INHERITED_CODEX_ENTRIES) {
    const ok = await copyEntryIfExists(
      path.join(sourceCodexHome, entry),
      path.join(profile.paths.profileHome, entry)
    );
    if (ok) {
      copied.push(entry);
    }
  }
  // Also preserve MCP/trusted projects from default config.toml if profile config doesn't exist yet
  const defaultToml = path.join(sourceCodexHome, "config.toml");
  const targetToml = path.join(profile.paths.profileHome, "config.toml");
  if ((await pathExists(defaultToml)) && !(await pathExists(targetToml))) {
    // Inherit tables only. Never bring another profile's root credentials,
    // provider definitions or model selection into a newly created account.
    const source = parse((await fs.readFile(defaultToml, "utf8")).replace(/^\uFEFF/, ""));
    const inherited = stringify(Object.fromEntries(Object.entries(source).filter(([key, value]) =>
      key !== "model_providers" && value && typeof value === "object" &&
      !Array.isArray(value) && !(value instanceof Date)
    )));
    await fs.writeFile(targetToml, inherited, { flag: "wx", mode: 0o600 });
    copied.push("config.toml (sections)");
  }
  return copied;
}

interface CodexSessionFileInfo {
  fullPath: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  uuids: string[];
}

function isCodexSessionFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".jsonl") || lower.endsWith(".jsonl.zst");
}

function extractUuids(value: string): string[] {
  const matches = value.match(UUID_PATTERN);
  return matches ? matches.map((m) => m.toLowerCase()) : [];
}

async function listCodexSessionFiles(rootDir: string): Promise<Map<string, CodexSessionFileInfo>> {
  const map = new Map<string, CodexSessionFileInfo>();
  if (!(await pathExists(rootDir))) {
    return map;
  }
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && isCodexSessionFile(entry.name)) {
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat) continue;
        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
        map.set(relPath, {
          fullPath,
          relPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          uuids: extractUuids(entry.name)
        });
      }
    }
  }
  await walk(rootDir);
  return map;
}

export async function countCodexSessions(codexHome: string): Promise<number> {
  const sessionsDir = path.join(codexHome, "sessions");
  const files = await listCodexSessionFiles(sessionsDir);
  return files.size;
}

async function copyFileResilient(src: string, dst: string): Promise<boolean> {
  try {
    await ensureDir(path.dirname(dst));
    await fs.copyFile(src, dst);
    return true;
  } catch {
    try {
      await ensureDir(path.dirname(dst));
      await pipeline(nodeFs.createReadStream(src), nodeFs.createWriteStream(dst));
      return true;
    } catch {
      return false;
    }
  }
}

async function removeSqliteWithSideFiles(dbPath: string): Promise<void> {
  await Promise.all([
    fs.rm(dbPath, { force: true }).catch(() => undefined),
    fs.rm(`${dbPath}-wal`, { force: true }).catch(() => undefined),
    fs.rm(`${dbPath}-shm`, { force: true }).catch(() => undefined),
    fs.rm(`${dbPath}-journal`, { force: true }).catch(() => undefined)
  ]);
}

async function mergeSessionIndexJsonl(
  srcPath: string,
  dstPath: string,
  mode: "merge" | "replace",
  skippedForeignIds: Set<string>
): Promise<boolean> {
  if (!(await pathExists(srcPath))) {
    return false;
  }
  const byId = new Map<string, { raw: string; updatedAtMs: number }>();
  const rawFallbackLines: string[] = [];
  const seenFallback = new Set<string>();

  const parseFile = async (filePath: string) => {
    if (!(await pathExists(filePath))) return;
    const text = await fs.readFile(filePath, "utf8").catch(() => "");
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as { id?: unknown; updated_at?: unknown };
        const id = typeof obj.id === "string" ? obj.id.trim().toLowerCase() : "";
        if (id) {
          if (skippedForeignIds.has(id)) continue;
          const ts =
            typeof obj.updated_at === "string" ? Date.parse(obj.updated_at) || 0 : 0;
          const prev = byId.get(id);
          if (!prev || ts >= prev.updatedAtMs) {
            byId.set(id, { raw: trimmed, updatedAtMs: ts });
          }
          continue;
        }
      } catch {
        // Keep unparseable lines deduplicated verbatim
      }
      if (!seenFallback.has(trimmed)) {
        seenFallback.add(trimmed);
        rawFallbackLines.push(trimmed);
      }
    }
  };

  if (mode === "merge") {
    await parseFile(dstPath);
  }
  await parseFile(srcPath);

  const lines = [...Array.from(byId.values()).map((v) => v.raw), ...rawFallbackLines];
  const nextContent = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  const prevContent = (await pathExists(dstPath))
    ? await fs.readFile(dstPath, "utf8").catch(() => "")
    : "";
  if (nextContent === prevContent) {
    return false;
  }
  await ensureDir(path.dirname(dstPath));
  await fs.writeFile(dstPath, nextContent, "utf8");
  return true;
}

async function mergeHistoryJsonl(
  srcPath: string,
  dstPath: string,
  mode: "merge" | "replace",
  skippedForeignIds: Set<string>
): Promise<boolean> {
  if (!(await pathExists(srcPath))) {
    return false;
  }
  const kept: string[] = [];
  const seen = new Set<string>();

  const parseFile = async (filePath: string) => {
    if (!(await pathExists(filePath))) return;
    const text = await fs.readFile(filePath, "utf8").catch(() => "");
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      try {
        const obj = JSON.parse(trimmed) as {
          id?: unknown;
          session_id?: unknown;
          thread_id?: unknown;
        };
        const candidateIds = [obj.id, obj.session_id, obj.thread_id]
          .filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
          .map((v) => v.trim().toLowerCase());
        if (candidateIds.some((id) => skippedForeignIds.has(id))) {
          continue;
        }
      } catch {
        // Keep non-JSON history lines as-is
      }
      seen.add(trimmed);
      kept.push(trimmed);
    }
  };

  if (mode === "merge") {
    await parseFile(dstPath);
  }
  await parseFile(srcPath);

  const nextContent = kept.length > 0 ? `${kept.join("\n")}\n` : "";
  const prevContent = (await pathExists(dstPath))
    ? await fs.readFile(dstPath, "utf8").catch(() => "")
    : "";
  if (nextContent === prevContent) {
    return false;
  }
  await ensureDir(path.dirname(dstPath));
  await fs.writeFile(dstPath, nextContent, "utf8");
  return true;
}

export async function syncCodexSessionHistory(
  profile: ProfileRecord,
  sourceCodexHome = getDefaultCodexHome(),
  options: CodexSessionSyncOptions = {}
): Promise<CodexSessionSyncResult> {
  const mode = options.mode ?? "merge";
  const targetAccountId = options.targetAccountId?.trim().toLowerCase() || null;
  const allowCrossAccount = Boolean(options.allowCrossAccount);

  if (
    path.resolve(sourceCodexHome) === path.resolve(profile.paths.profileHome) ||
    !(await pathExists(sourceCodexHome))
  ) {
    return { copiedItems: [], syncedConversations: 0, skippedForeignConversations: 0 };
  }

  await assertDirectoryMatchesEngine(sourceCodexHome, "codex");
  await ensureDir(profile.paths.profileHome);

  const copiedItems: string[] = [];
  const skippedForeignIds = new Set<string>();
  let syncedConversations = 0;
  let skippedForeignConversations = 0;
  let removedTargetConversations = 0;

  for (const subdir of ["sessions", "archived_sessions"] as const) {
    const srcRoot = path.join(sourceCodexHome, subdir);
    const dstRoot = path.join(profile.paths.profileHome, subdir);
    const [srcFiles, dstFiles] = await Promise.all([
      listCodexSessionFiles(srcRoot),
      listCodexSessionFiles(dstRoot)
    ]);

    const allowedSourceRelPaths = new Set<string>();
    let subdirCopied = 0;

    for (const [relPath, srcInfo] of srcFiles.entries()) {
      if (
        targetAccountId &&
        !allowCrossAccount &&
        relPath.toLowerCase().endsWith(".jsonl")
      ) {
        const meta = await readCodexSessionCreatorAccountId(srcInfo.fullPath);
        if (meta.creatorAccountId && meta.creatorAccountId !== targetAccountId) {
          if (meta.sessionId) {
            skippedForeignIds.add(meta.sessionId.toLowerCase());
          }
          for (const uuid of srcInfo.uuids) {
            skippedForeignIds.add(uuid);
          }
          skippedForeignConversations += 1;
          continue;
        }
      }

      allowedSourceRelPaths.add(relPath);
      const dstInfo = dstFiles.get(relPath);
      const needsCopy =
        mode === "replace" ||
        !dstInfo ||
        srcInfo.mtimeMs > dstInfo.mtimeMs + 250 ||
        srcInfo.size !== dstInfo.size;

      if (!needsCopy) {
        continue;
      }

      const dstPath = path.join(dstRoot, ...relPath.split("/"));
      if (await copyFileResilient(srcInfo.fullPath, dstPath)) {
        subdirCopied += 1;
        syncedConversations += 1;
      }
    }

    if (mode === "replace") {
      for (const [relPath, dstInfo] of dstFiles.entries()) {
        if (!allowedSourceRelPaths.has(relPath)) {
          await fs.rm(dstInfo.fullPath, { force: true }).catch(() => undefined);
          removedTargetConversations += 1;
        }
      }
    }

    if (subdirCopied > 0) {
      copiedItems.push(`${subdir} (${subdirCopied})`);
    }
  }

  if (
    await mergeSessionIndexJsonl(
      path.join(sourceCodexHome, "session_index.jsonl"),
      path.join(profile.paths.profileHome, "session_index.jsonl"),
      mode,
      skippedForeignIds
    )
  ) {
    copiedItems.push("session_index.jsonl");
  }

  if (
    await mergeHistoryJsonl(
      path.join(sourceCodexHome, "history.jsonl"),
      path.join(profile.paths.profileHome, "history.jsonl"),
      mode,
      skippedForeignIds
    )
  ) {
    copiedItems.push("history.jsonl");
  }

  // Never copy source's state_5.sqlite / sqlite/codex.db directly:
  // 1) source DB rows hardcode source rollout_path (leaking writes back to source dir),
  // 2) source DB may contain foreign-account rows that were filtered out above,
  // 3) overwriting in merge mode wipes target's unique threads.
  // Instead, back up existing target state_5.sqlite and clear local SQLite index caches
  // so Codex's startup backfill cleanly indexes local isolated sessions/ + session_index.jsonl.
  if (syncedConversations > 0 || removedTargetConversations > 0) {
    const targetStateDb = path.join(profile.paths.profileHome, "state_5.sqlite");
    if (await pathExists(targetStateDb)) {
      const backupDir = path.join(profile.paths.profileHome, "backups");
      await ensureDir(backupDir);
      await copyFileResilient(targetStateDb, path.join(backupDir, "state_5.pre-sync.sqlite"));
    }
    for (const relDb of CODEX_RECONCILED_SQLITE_REL_PATHS) {
      await removeSqliteWithSideFiles(path.join(profile.paths.profileHome, relDb));
    }
    copiedItems.push("state_5.sqlite (reconcile-on-launch)");
  }

  return {
    copiedItems,
    syncedConversations,
    skippedForeignConversations
  };
}

export async function createCodexConfigBackup(
  profile: ProfileRecord,
  configPath: string
): Promise<string> {
  const backupDir = path.join(profile.paths.profileHome, "backups");
  await ensureDir(backupDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(backupDir, `config-${stamp}.toml`);
  await fs.copyFile(configPath, backupPath);
  return backupPath;
}

export async function listCodexConfigBackups(profile: ProfileRecord): Promise<ConfigBackupItem[]> {
  const backupDir = path.join(profile.paths.profileHome, "backups");
  if (!(await pathExists(backupDir))) {
    return [];
  }
  const entries = await fs.readdir(backupDir, { withFileTypes: true });
  const items: ConfigBackupItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".toml")) continue;
    const fullPath = path.join(backupDir, entry.name);
    const stat = await fs.stat(fullPath);
    items.push({
      fileName: entry.name,
      backupPath: fullPath,
      createdAt: stat.mtime.toISOString(),
      sizeBytes: stat.size
    });
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function restoreCodexConfigBackup(
  profile: ProfileRecord,
  backupPath: string
): Promise<void> {
  const configPath = path.join(profile.paths.profileHome, "config.toml");
  await ensureDir(path.dirname(configPath));
  await fs.copyFile(backupPath, configPath);
}

export interface CodexLaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function buildCodexLaunchSpec(
  profile: ProfileRecord,
  executablePath: string,
  secretApiKey: string | null
): CodexLaunchSpec {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_HOME: profile.paths.profileHome,
    CODEX_ELECTRON_USER_DATA_PATH: profile.paths.userDataDir,
    USER_DATA_DIR: profile.paths.userDataDir
  };

  if (profile.provider.proxyUrl?.trim()) {
    const proxy = profile.provider.proxyUrl.trim();
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
  }

  if (profile.auth.mode !== "chatgpt_account" && secretApiKey) {
    env[profile.provider.envKeyName] = secretApiKey;
    if (profile.auth.mode === "official_openai") {
      env.OPENAI_API_KEY = secretApiKey;
    }
  }

  return {
    command: executablePath,
    args: [`--user-data-dir=${profile.paths.userDataDir}`],
    cwd: path.dirname(executablePath),
    env
  };
}
