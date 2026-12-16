import fs from "node:fs/promises";
import path from "node:path";
import type {
  AccountIdentitySummary,
  AccountMatchStatus,
  EngineType,
  ProfileRecord
} from "../../src/shared/types.js";
import { pathExists, readJsonFile } from "./fs-utils.js";
import {
  getDefaultAntigravityUserDataDir,
  getDefaultCodexHome,
  getDefaultGeminiDir
} from "./paths.js";

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return null;
  }
  return trimmed.toLowerCase();
}

function normalizeId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function detectCodexAccountIdentity(
  codexHome: string
): Promise<AccountIdentitySummary> {
  const authPath = path.join(codexHome, "auth.json");
  if (!(await pathExists(authPath))) {
    return {
      engine: "codex",
      authKind: "unknown",
      accountId: null,
      email: null,
      displayName: null,
      label: null
    };
  }

  const raw = await readJsonFile<Record<string, unknown>>(authPath, {});
  const tokens =
    raw.tokens && typeof raw.tokens === "object"
      ? (raw.tokens as Record<string, unknown>)
      : null;

  const claims = decodeJwtPayload(tokens?.id_token);
  const authClaims =
    claims && typeof claims["https://api.openai.com/auth"] === "object" && claims["https://api.openai.com/auth"]
      ? (claims["https://api.openai.com/auth"] as Record<string, unknown>)
      : null;

  const accountId =
    normalizeId(tokens?.account_id) ??
    normalizeId(authClaims?.chatgpt_account_id) ??
    normalizeId(raw.account_id);
  const email = normalizeEmail(claims?.email) ?? normalizeEmail(raw.email);
  const displayName =
    typeof claims?.name === "string" && claims.name.trim() ? claims.name.trim() : null;

  if (accountId || email) {
    const shortId = accountId ? accountId.slice(0, 8) : null;
    const label = email
      ? displayName
        ? `${email} (${displayName})`
        : email
      : displayName && shortId
        ? `${displayName} (${shortId})`
        : accountId;

    return {
      engine: "codex",
      authKind: "chatgpt",
      accountId,
      email,
      displayName,
      label
    };
  }

  const authMode = typeof raw.auth_mode === "string" ? raw.auth_mode.toLowerCase() : "";
  if (authMode === "apikey" || (typeof raw.OPENAI_API_KEY === "string" && raw.OPENAI_API_KEY.trim())) {
    return {
      engine: "codex",
      authKind: "api_key",
      accountId: null,
      email: null,
      displayName: null,
      label: "API Key"
    };
  }

  return {
    engine: "codex",
    authKind: "unknown",
    accountId: null,
    email: null,
    displayName: null,
    label: null
  };
}

export async function detectAntigravityAccountIdentity(
  geminiDir: string,
  userDataDir?: string
): Promise<AccountIdentitySummary> {
  let email: string | null = null;
  let displayName: string | null = null;

  // 1. Isolated Antigravity standalone OAuth token metadata (non-secret id_token_email field)
  const standaloneTokenPath = path.join(geminiDir, "jetski-standalone-oauth-token");
  if (await pathExists(standaloneTokenPath)) {
    const tokenDoc = await readJsonFile<Record<string, unknown>>(standaloneTokenPath, {});
    email =
      normalizeEmail(tokenDoc.id_token_email) ??
      normalizeEmail(tokenDoc.email) ??
      normalizeEmail(tokenDoc.user_email);
    if (!email && tokenDoc.id_token) {
      const claims = decodeJwtPayload(tokenDoc.id_token);
      email = normalizeEmail(claims?.email);
      if (typeof claims?.name === "string" && claims.name.trim()) {
        displayName = claims.name.trim();
      }
    }
  }

  // 2. Antigravity Electron app_storage.json (used by both native default and isolated instances)
  if (!email && userDataDir) {
    const appStoragePath = path.join(userDataDir, "app_storage.json");
    if (await pathExists(appStoragePath)) {
      const storage = await readJsonFile<Record<string, unknown>>(appStoragePath, {});
      email =
        normalizeEmail(storage["agy.onboarding.lastLoginUsername"]) ??
        normalizeEmail(storage.lastLoginUsername) ??
        normalizeEmail(storage.userEmail);
    }
  }

  // 3. Antigravity IDE globalStorage/storage.json fallback
  if (!email && userDataDir) {
    const ideStoragePath = path.join(userDataDir, "User", "globalStorage", "storage.json");
    if (await pathExists(ideStoragePath)) {
      const storage = await readJsonFile<Record<string, unknown>>(ideStoragePath, {});
      email = normalizeEmail(storage.userEmail) ?? normalizeEmail(storage.email);
    }
  }

  // 4. Optional non-secret email field inside .gemini/config/config.json
  if (!email) {
    const configPath = path.join(geminiDir, "config", "config.json");
    if (await pathExists(configPath)) {
      const cfg = await readJsonFile<Record<string, unknown>>(configPath, {});
      email = normalizeEmail(cfg.userEmail) ?? normalizeEmail(cfg.email);
    }
  }

  if (email) {
    return {
      engine: "antigravity",
      authKind: "google",
      accountId: email,
      email,
      displayName,
      label: displayName ? `${email} (${displayName})` : email
    };
  }

  return {
    engine: "antigravity",
    authKind: "unknown",
    accountId: null,
    email: null,
    displayName: null,
    label: null
  };
}

export async function detectProfileAccountIdentity(
  profile: ProfileRecord
): Promise<AccountIdentitySummary> {
  if (profile.engine === "codex") {
    const detected = await detectCodexAccountIdentity(profile.paths.profileHome);
    if (detected.authKind === "unknown" && profile.auth.mode !== "chatgpt_account") {
      return { ...detected, authKind: "api_key", label: "API Key" };
    }
    return detected;
  }

  const geminiDir = profile.useDefaultHome
    ? getDefaultGeminiDir()
    : path.join(profile.paths.profileHome, ".gemini");
  const userDataDir = profile.useDefaultHome
    ? getDefaultAntigravityUserDataDir(profile.antigravityVariant ?? "antigravity_app")
    : profile.paths.userDataDir;

  const detected = await detectAntigravityAccountIdentity(geminiDir, userDataDir);
  if (detected.authKind === "unknown" && profile.auth.mode !== "google_account") {
    return { ...detected, authKind: "api_key", label: "API Key / Gateway" };
  }
  return detected;
}

export async function detectDefaultEngineAccountIdentity(
  engine: EngineType,
  antigravityVariant: "antigravity_app" | "antigravity_ide" = "antigravity_app"
): Promise<AccountIdentitySummary> {
  if (engine === "codex") {
    return detectCodexAccountIdentity(getDefaultCodexHome());
  }
  return detectAntigravityAccountIdentity(
    getDefaultGeminiDir(),
    getDefaultAntigravityUserDataDir(antigravityVariant)
  );
}

export function formatAccountBrief(account: AccountIdentitySummary): string {
  if (account.email) return account.email;
  if (account.label) return account.label;
  if (account.accountId) return account.accountId;
  if (account.authKind === "api_key") return "API Key";
  return "未检测到登录账号";
}

function hasOAuthIdentity(account: AccountIdentitySummary): boolean {
  return Boolean(account.accountId || account.email);
}

export function compareAccountIdentities(
  source: AccountIdentitySummary,
  target: AccountIdentitySummary
): {
  status: AccountMatchStatus;
  syncAllowedByDefault: boolean;
  reason?: string;
} {
  if (source.engine !== target.engine) {
    return {
      status: "mismatch",
      syncAllowedByDefault: false,
      reason: `引擎不匹配：来源为 ${source.engine}，目标为 ${target.engine}`
    };
  }

  const srcHas = hasOAuthIdentity(source);
  const dstHas = hasOAuthIdentity(target);

  if (srcHas && dstHas) {
    const sameById =
      Boolean(source.accountId && target.accountId) &&
      source.accountId!.toLowerCase() === target.accountId!.toLowerCase();
    const sameByEmail =
      Boolean(source.email && target.email) &&
      source.email!.toLowerCase() === target.email!.toLowerCase();

    if (sameById || sameByEmail) {
      return {
        status: "same",
        syncAllowedByDefault: true,
        reason: `同账号 (${formatAccountBrief(target)})`
      };
    }

    return {
      status: "mismatch",
      syncAllowedByDefault: false,
      reason: `账号不一致：来源为 ${formatAccountBrief(source)}，目标为 ${formatAccountBrief(target)}`
    };
  }

  if (dstHas && !srcHas) {
    return {
      status: "source_unassigned",
      syncAllowedByDefault: false,
      reason: `无法确认来源登录账号，而目标已登录 ${formatAccountBrief(target)}；为防止串号已默认阻止`
    };
  }

  if (srcHas && !dstHas) {
    return {
      status: "target_unassigned",
      syncAllowedByDefault: true,
      reason: `目标尚未登录账号，来源账号为 ${formatAccountBrief(source)}`
    };
  }

  return {
    status: "unknown",
    syncAllowedByDefault: true
  };
}

export async function assertDirectoryMatchesEngine(
  dirPath: string,
  expectedEngine: EngineType
): Promise<void> {
  if (!(await pathExists(dirPath))) {
    return;
  }
  const normalized = path.resolve(dirPath).replace(/\\/g, "/").toLowerCase();
  if (expectedEngine === "codex") {
    const looksLikeGeminiDir =
      path.basename(normalized) === ".gemini" ||
      ((await pathExists(path.join(dirPath, "antigravity", "conversations"))) &&
        !(await pathExists(path.join(dirPath, "sessions"))) &&
        !(await pathExists(path.join(dirPath, "auth.json"))));
    if (looksLikeGeminiDir) {
      throw new Error(
        `检测到来源目录「${dirPath}」属于 Antigravity 数据目录，已阻止将其同步到 Codex 配置。`
      );
    }
  } else {
    const looksLikeCodexDir =
      path.basename(normalized) === ".codex" ||
      path.basename(normalized) === "codex-home" ||
      ((await pathExists(path.join(dirPath, "state_5.sqlite"))) &&
        !(await pathExists(path.join(dirPath, "antigravity"))) &&
        !(await pathExists(path.join(dirPath, "antigravity-ide"))));
    if (looksLikeCodexDir) {
      throw new Error(
        `检测到来源目录「${dirPath}」属于 Codex 数据目录，已阻止将其同步到 Antigravity 配置。`
      );
    }
  }
}

export async function readCodexSessionCreatorAccountId(jsonlFilePath: string): Promise<{
  sessionId: string | null;
  creatorAccountId: string | null;
}> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(jsonlFilePath, "r");
    const buf = Buffer.alloc(32 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead <= 0) {
      return { sessionId: null, creatorAccountId: null };
    }
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const newlineIdx = text.indexOf("\n");
    const firstLine = (newlineIdx >= 0 ? text.slice(0, newlineIdx) : text).trim();
    if (!firstLine) {
      return { sessionId: null, creatorAccountId: null };
    }
    const parsed = JSON.parse(firstLine) as {
      type?: string;
      payload?: {
        id?: unknown;
        session_id?: unknown;
        creator_account_id?: unknown;
      };
    };
    if (parsed.type !== "session_meta" || !parsed.payload || typeof parsed.payload !== "object") {
      return { sessionId: null, creatorAccountId: null };
    }
    const sessionId =
      typeof parsed.payload.id === "string"
        ? parsed.payload.id.trim()
        : typeof parsed.payload.session_id === "string"
          ? parsed.payload.session_id.trim()
          : null;
    const creatorAccountId = normalizeId(parsed.payload.creator_account_id);
    return { sessionId, creatorAccountId };
  } catch {
    return { sessionId: null, creatorAccountId: null };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
