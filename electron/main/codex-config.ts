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

  let extraContent = "";
  if (options.preserveExtraSections && (await pathExists(configPath))) {
    const existing = await fs.readFile(configPath, "utf8");
    const preservedLines = extractPreservedTomlSections(existing);
    if (preservedLines) {
      extraContent = `\n${preservedLines}\n`;
    }
  }

  await fs.writeFile(configPath, `${renderCodexConfigToml(profile)}${extraContent}`, {
    encoding: "utf8",
    mode: 0o600
  });
  return configPath;
}

function extractPreservedTomlSections(tomlText: string): string {
  const lines = tomlText.split(/\r?\n/);
  const kept: string[] = [];
  let inTable = false;
  let skipTable = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      inTable = true;
      skipTable = trimmed.startsWith("[model_providers.");
    }
    if (inTable && !skipTable) {
      kept.push(line);
    }
  }
  return kept.join("\n").trim();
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
  // Also preserve MCP/trusted projects from default config.toml if profile config doesn't exist yet,
  // while stripping shared local gateways (e.g. Magpie) and source-home marketplace paths.
  const defaultToml = path.join(sourceCodexHome, "config.toml");
  const targetToml = path.join(profile.paths.profileHome, "config.toml");
  if ((await pathExists(defaultToml)) && !(await pathExists(targetToml))) {
    const sourceText = await fs.readFile(defaultToml, "utf8");
    const sanitized = isolateCodexConfigTomlText(sourceText, {
      mode: "inherit",
      profileBaseUrl: profile.provider.baseUrl,
      profileModel: profile.provider.model,
      sourceCodexHome
    });
    await fs.writeFile(targetToml, sanitized.text, { encoding: "utf8", mode: 0o600 });
    copied.push(
      sanitized.changed ? "config.toml (sanitized)" : "config.toml (sections)"
    );
  }
  return copied;
}

const MAGPIE_CATALOG_FILENAMES = new Set([
  "magpie-desktop-models.json",
  "magpie-models.json"
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);

const AMBIENT_CODEX_BASE_URL_ENV_VARS = [
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "CHATGPT_BASE_URL"
] as const;

const AMBIENT_CODEX_AUTH_ENV_VARS = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID"
] as const;

export interface CodexConfigIsolationResult {
  text: string;
  changed: boolean;
  removedKeys: string[];
  removedTables: string[];
  warnings: string[];
  detectedGatewayUrl: string | null;
}

export interface CodexLaunchIsolationResult {
  changed: boolean;
  removedKeys: string[];
  warnings: string[];
  detectedGatewayUrl: string | null;
  backupPath?: string;
}

function stripTomlInlineComment(rawValue: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return rawValue.slice(0, i).trim();
    }
  }
  return rawValue.trim();
}

function parseTomlStringValue(rawValue: string): string | null {
  const cleaned = stripTomlInlineComment(rawValue);
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    try {
      const parsed = JSON.parse(cleaned);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return cleaned.slice(1, -1);
    }
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) {
    return cleaned.slice(1, -1);
  }
  return null;
}

function parseTomlKeyValue(line: string): { key: string; value: string | null } | null {
  const match = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
  if (!match) return null;
  return {
    key: match[1],
    value: parseTomlStringValue(match[2])
  };
}

function parseTomlTableHeader(line: string): string | null {
  const trimmed = line.trim();
  const match = trimmed.match(/^\[\[?([^\[\]]+?)\]\]?\s*(?:#.*)?$/);
  return match ? match[1].trim() : null;
}

function isMagpieCommentLine(line: string | undefined): boolean {
  return Boolean(line && /^\s*#\s*magpie\b/i.test(line));
}

function isMagpieCatalogValue(value: string | null): boolean {
  if (!value) return false;
  const baseName = path.win32.basename(value.replace(/\//g, "\\")).toLowerCase();
  return MAGPIE_CATALOG_FILENAMES.has(baseName);
}

function normalizeUrlForCompare(rawUrl: string | undefined): string {
  return rawUrl ? rawUrl.trim().replace(/\/+$/, "").toLowerCase() : "";
}

function parseLoopbackUrl(rawUrl: string | null): URL | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isCodexBackendApiLoopback(url: URL): boolean {
  const normalizedPath = url.pathname.replace(/\/+$/, "").toLowerCase();
  return (
    normalizedPath === "/backend-api/codex" ||
    normalizedPath.startsWith("/backend-api/codex/")
  );
}

function isPathInsideDir(candidatePath: string | null, rootDir: string | undefined): boolean {
  if (!candidatePath || !rootDir) return false;
  const stripWinPrefix = (value: string) =>
    value
      .replace(/^\\\\\?\\/, "")
      .replace(/^\/\/\?\//, "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
  const normCandidate = stripWinPrefix(candidatePath);
  const normRoot = stripWinPrefix(path.resolve(rootDir));
  return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}/`);
}

function isNamespacedGatewayModel(model: string | null | undefined): boolean {
  return Boolean(model && model.trim().includes("/"));
}

function stripTomlMarketplaceTablesForSource(
  lines: string[],
  sourceCodexHome: string,
  removedTables: string[]
): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const tableName = parseTomlTableHeader(lines[i]);
    if (!tableName || !/^marketplaces\./i.test(tableName)) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    let j = i + 1;
    let sourceValue: string | null = null;
    while (j < lines.length && !parseTomlTableHeader(lines[j])) {
      const kv = parseTomlKeyValue(lines[j]);
      if (kv?.key === "source") {
        sourceValue = kv.value;
      }
      j += 1;
    }
    if (isPathInsideDir(sourceValue, sourceCodexHome)) {
      removedTables.push(tableName);
      i = j;
      continue;
    }
    for (let k = i; k < j; k += 1) {
      out.push(lines[k]);
    }
    i = j;
  }
  return out;
}

function stripTomlTableByName(
  lines: string[],
  targetTableLower: string,
  removedTables: string[]
): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const tableName = parseTomlTableHeader(lines[i]);
    if (!tableName || tableName.toLowerCase() !== targetTableLower) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    removedTables.push(tableName);
    let j = i + 1;
    while (j < lines.length && !parseTomlTableHeader(lines[j])) {
      j += 1;
    }
    i = j;
  }
  return out;
}

export function isolateCodexConfigTomlText(
  tomlText: string,
  options: {
    mode: "launch" | "inherit";
    profileBaseUrl?: string;
    profileModel?: string;
    sourceCodexHome?: string;
  }
): CodexConfigIsolationResult {
  const eol = tomlText.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNewline = tomlText.endsWith("\n");
  const rawLines = tomlText.replace(/\r\n/g, "\n").split("\n");
  if (hasTrailingNewline && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  let firstTableIdx = rawLines.length;
  let modelProvider: string | null = null;
  let topLevelModel: string | null = null;
  let openaiBaseUrl: string | null = null;
  let openaiBaseUrlIdx = -1;
  let modelCatalogJson: string | null = null;
  let modelCatalogIdx = -1;
  let hasMagpieProviderTable = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const tableName = parseTomlTableHeader(rawLines[i]);
    if (tableName) {
      if (firstTableIdx === rawLines.length) {
        firstTableIdx = i;
      }
      if (tableName.toLowerCase() === "model_providers.magpie") {
        hasMagpieProviderTable = true;
      }
      continue;
    }
    if (i < firstTableIdx) {
      const kv = parseTomlKeyValue(rawLines[i]);
      if (!kv) continue;
      if (kv.key === "model_provider") modelProvider = kv.value;
      if (kv.key === "model") topLevelModel = kv.value;
      if (kv.key === "openai_base_url") {
        openaiBaseUrl = kv.value;
        openaiBaseUrlIdx = i;
      }
      if (kv.key === "model_catalog_json") {
        modelCatalogJson = kv.value;
        modelCatalogIdx = i;
      }
    }
  }

  const removedKeys: string[] = [];
  const removedTables: string[] = [];
  const warnings: string[] = [];
  const dropIndices = new Set<number>();

  const profileBaseNorm = normalizeUrlForCompare(options.profileBaseUrl);
  const effectiveBaseNorm = normalizeUrlForCompare(openaiBaseUrl ?? undefined);
  const baseMatchesProfile = Boolean(profileBaseNorm && effectiveBaseNorm === profileBaseNorm);
  const loopbackUrl = parseLoopbackUrl(openaiBaseUrl);
  const openaiHasMagpieComment =
    openaiBaseUrlIdx >= 0 && isMagpieCommentLine(rawLines[openaiBaseUrlIdx - 1]);
  const catalogHasMagpieComment =
    modelCatalogIdx >= 0 && isMagpieCommentLine(rawLines[modelCatalogIdx - 1]);
  const catalogIsMagpie = isMagpieCatalogValue(modelCatalogJson) || catalogHasMagpieComment;

  const isSharedMagpieGateway = Boolean(
    openaiBaseUrl &&
      !baseMatchesProfile &&
      (openaiHasMagpieComment ||
        (loopbackUrl &&
          isCodexBackendApiLoopback(loopbackUrl) &&
          (catalogIsMagpie || hasMagpieProviderTable || loopbackUrl.port === "3425")))
  );

  const effectiveModel = topLevelModel ?? options.profileModel ?? null;
  const usesGatewayModel = isNamespacedGatewayModel(effectiveModel);
  const usesCustomProvider = Boolean(
    modelProvider && modelProvider.trim().toLowerCase() !== "openai"
  );

  let detectedGatewayUrl: string | null = null;
  if (openaiBaseUrl && !baseMatchesProfile && loopbackUrl) {
    detectedGatewayUrl = openaiBaseUrl;
  }

  if (options.mode === "inherit") {
    if (openaiBaseUrl && !baseMatchesProfile && (isSharedMagpieGateway || loopbackUrl)) {
      dropIndices.add(openaiBaseUrlIdx);
      if (openaiHasMagpieComment) {
        dropIndices.add(openaiBaseUrlIdx - 1);
      }
      removedKeys.push("openai_base_url");
    }
    if (modelCatalogIdx >= 0 && catalogIsMagpie) {
      dropIndices.add(modelCatalogIdx);
      if (catalogHasMagpieComment) {
        dropIndices.add(modelCatalogIdx - 1);
      }
      removedKeys.push("model_catalog_json");
    }
    if (removedKeys.includes("model_catalog_json") && isNamespacedGatewayModel(topLevelModel)) {
      const modelIdx = rawLines.findIndex(
        (line, idx) => idx < firstTableIdx && parseTomlKeyValue(line)?.key === "model"
      );
      if (modelIdx >= 0) {
        dropIndices.add(modelIdx);
        removedKeys.push("model");
      }
    }
  } else {
    if (usesCustomProvider) {
      if (detectedGatewayUrl) {
        warnings.push(
          `检测到自定义 model_provider="${modelProvider}" 且 openai_base_url 指向本地地址 ${detectedGatewayUrl}；未自动修改，多账号共用同一本地网关可能串用额度冷却。`
        );
      }
    } else if (isSharedMagpieGateway) {
      if (usesGatewayModel) {
        warnings.push(
          `检测到共享本地网关 ${openaiBaseUrl}（如 Magpie），但当前模型 "${effectiveModel}" 依赖该网关；已保留配置以避免中断。多账号共用时可能串用 429 冷却，建议切回官方原生模型后重启该实例。`
        );
      } else {
        dropIndices.add(openaiBaseUrlIdx);
        if (openaiHasMagpieComment) {
          dropIndices.add(openaiBaseUrlIdx - 1);
        }
        removedKeys.push("openai_base_url");
        if (modelCatalogIdx >= 0 && catalogIsMagpie) {
          dropIndices.add(modelCatalogIdx);
          if (catalogHasMagpieComment) {
            dropIndices.add(modelCatalogIdx - 1);
          }
          removedKeys.push("model_catalog_json");
        }
      }
    } else if (openaiBaseUrl && !baseMatchesProfile && loopbackUrl) {
      warnings.push(
        `检测到本地 openai_base_url=${openaiBaseUrl}；未识别为 Magpie 注入项，已保留配置。若多个 Codex 实例共用该网关，请确认其按账号隔离 429 冷却与额度状态。`
      );
    } else if (modelCatalogIdx >= 0 && catalogIsMagpie && !usesGatewayModel) {
      dropIndices.add(modelCatalogIdx);
      if (catalogHasMagpieComment) {
        dropIndices.add(modelCatalogIdx - 1);
      }
      removedKeys.push("model_catalog_json");
    }
  }

  let nextLines = rawLines.filter((_line, idx) => !dropIndices.has(idx));

  if (options.mode === "inherit") {
    nextLines = stripTomlTableByName(nextLines, "model_providers.magpie", removedTables);
    if (options.sourceCodexHome) {
      nextLines = stripTomlMarketplaceTablesForSource(
        nextLines,
        options.sourceCodexHome,
        removedTables
      );
    }
  }

  const changed = removedKeys.length > 0 || removedTables.length > 0;
  if (!changed) {
    return {
      text: tomlText,
      changed: false,
      removedKeys,
      removedTables,
      warnings,
      detectedGatewayUrl
    };
  }

  const text = `${nextLines.join(eol)}${hasTrailingNewline ? eol : ""}`;
  return {
    text,
    changed: true,
    removedKeys,
    removedTables,
    warnings,
    detectedGatewayUrl
  };
}

export async function isolateCodexConfigForLaunch(
  profile: ProfileRecord
): Promise<CodexLaunchIsolationResult> {
  if (profile.auth.mode !== "chatgpt_account") {
    return {
      changed: false,
      removedKeys: [],
      warnings: [],
      detectedGatewayUrl: null
    };
  }

  const configPath = path.join(profile.paths.profileHome, "config.toml");
  if (!(await pathExists(configPath))) {
    return {
      changed: false,
      removedKeys: [],
      warnings: [],
      detectedGatewayUrl: null
    };
  }

  const existing = await fs.readFile(configPath, "utf8");
  const result = isolateCodexConfigTomlText(existing, {
    mode: "launch",
    profileBaseUrl: profile.provider.baseUrl,
    profileModel: profile.provider.model
  });

  if (!result.changed) {
    return {
      changed: false,
      removedKeys: result.removedKeys,
      warnings: result.warnings,
      detectedGatewayUrl: result.detectedGatewayUrl
    };
  }

  const backupDir = path.join(profile.paths.profileHome, "backups");
  await ensureDir(backupDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(backupDir, `config-pre-gateway-isolation-${stamp}.toml`);
  await fs.copyFile(configPath, backupPath);

  const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, result.text, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, configPath);

  return {
    changed: true,
    removedKeys: result.removedKeys,
    warnings: result.warnings,
    detectedGatewayUrl: result.detectedGatewayUrl,
    backupPath
  };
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

  for (const key of AMBIENT_CODEX_BASE_URL_ENV_VARS) {
    if (profile.auth.mode === "chatgpt_account" || key !== profile.provider.envKeyName) {
      delete env[key];
    }
  }

  if (profile.auth.mode === "chatgpt_account") {
    for (const key of AMBIENT_CODEX_AUTH_ENV_VARS) {
      delete env[key];
    }
  } else if (profile.auth.mode === "third_party_responses") {
    for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY"] as const) {
      if (key !== profile.provider.envKeyName) {
        delete env[key];
      }
    }
  }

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
