import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CodexCatalogModelItem,
  CodexModelsCatalogResult,
  ProfileQuotaSnapshot,
  ProfileRecord,
  QuotaWindowSnapshot
} from "../../src/shared/types.js";
import { detectProfileAccountIdentity } from "./account-identity.js";
import {
  buildCliSpawnArgs,
  buildIsolatedCodexCliEnv,
  resolveCodexCliExecutable
} from "./cli-resolver.js";
import { pathExists, readJsonFile } from "./fs-utils.js";
import { getDefaultCodexHome } from "./paths.js";

const FIVE_HOUR_MINUTES = 300;
const WEEKLY_MINUTES = 10080;
const DEFAULT_RECOMMENDED_MODEL = "gpt-6-luna";

interface RawCodexWindow {
  usedPercent?: number | null;
  used_percent?: number | null;
  windowDurationMins?: number | null;
  window_minutes?: number | null;
  resetsAt?: number | null;
  resets_at?: number | null;
}

interface RawCodexRateLimitBucket {
  limitId?: string | null;
  limit_id?: string | null;
  limitName?: string | null;
  limit_name?: string | null;
  planType?: string | null;
  plan_type?: string | null;
  rateLimitReachedType?: string | null;
  rate_limit_reached_type?: string | null;
  primary?: RawCodexWindow | null;
  secondary?: RawCodexWindow | null;
}

interface RawAppServerRateLimitsResponse {
  ordinaryUsageAllowed?: boolean | null;
  rateLimits?: RawCodexRateLimitBucket | null;
  rateLimitsByLimitId?: Record<string, RawCodexRateLimitBucket | null> | null;
  rateLimitResetCredits?: { availableCount?: number | null } | null;
}

/**
 * In-memory observation cache per profile so we can immediately distinguish a locked
 * `resetsAt` (stays fixed across reads) from a drifting idle placeholder (`now + 5h`).
 */
const observedFiveHourResets = new Map<string, { resetsAtEpochSec: number; observedAtMs: number }>();

export function markCodexProfileWindowAnchored(
  profileId: string,
  resetsAtEpochSec: number,
  nowMs = Date.now()
): void {
  observedFiveHourResets.set(profileId, {
    resetsAtEpochSec,
    observedAtMs: nowMs - 5_000
  });
}

export function clearObservedCodexResetsCache(): void {
  observedFiveHourResets.clear();
}

/**
 * Determines whether a Codex 5-hour window is actively ticking down.
 * Note: When a 5h window has NOT been activated yet, Codex returns
 * `usedPercent = 0` and a floating placeholder `resetsAt ≈ now + 5h` that advances
 * every second. Once activated (even by a tiny `gpt-6-luna` ping that rounds to 0% used),
 * `resetsAt` locks permanently and counts down.
 */
export function isCodexFiveHourWindowActive(
  input: {
    usedPercent: number | null;
    windowMinutes: number | null;
    resetsAtEpochSec: number | null;
    previousObserved?: { resetsAtEpochSec: number; observedAtMs: number } | null;
  },
  nowMs = Date.now()
): boolean {
  if (input.windowMinutes !== FIVE_HOUR_MINUTES) {
    return false;
  }
  if (input.usedPercent !== null && input.usedPercent > 0) {
    return true;
  }
  if (input.resetsAtEpochSec !== null) {
    const remainingSec = input.resetsAtEpochSec - nowMs / 1000;
    const fullWindowSec = input.windowMinutes * 60;
    // If resetsAt stayed fixed across >= 2 seconds of wall clock time, it is mathematically locked (not drifting).
    if (
      input.previousObserved &&
      nowMs - input.previousObserved.observedAtMs >= 2_000 &&
      Math.abs(input.previousObserved.resetsAtEpochSec - input.resetsAtEpochSec) <= 1 &&
      remainingSec > 0
    ) {
      return true;
    }
    // Allow 15s clock/network tolerance around the floating "now + 5h" placeholder.
    return remainingSec > 0 && remainingSec < fullWindowSec - 15;
  }
  return false;
}

function classifyWindowKind(windowMinutes: number | null): "five_hour" | "weekly" | "other" {
  if (windowMinutes === FIVE_HOUR_MINUTES) return "five_hour";
  if (windowMinutes === WEEKLY_MINUTES) return "weekly";
  return "other";
}

function formatWindowLabel(windowMinutes: number | null, fallbackName: string): string {
  if (windowMinutes === FIVE_HOUR_MINUTES) return "5h";
  if (windowMinutes === WEEKLY_MINUTES) return "Weekly";
  if (windowMinutes && windowMinutes >= 1440 && windowMinutes % 1440 === 0) {
    return `${windowMinutes / 1440}d`;
  }
  if (windowMinutes && windowMinutes > 0) {
    return `${windowMinutes}m`;
  }
  return fallbackName;
}

function normalizeWindow(
  raw: RawCodexWindow | null | undefined,
  slot: "primary" | "secondary",
  reachedType: string | null | undefined,
  sourceMode: "live" | "rollout",
  nowMs: number,
  profileId?: string
): QuotaWindowSnapshot | null {
  if (!raw) return null;
  const windowMinutesRaw = raw.windowDurationMins ?? raw.window_minutes ?? null;
  const windowMinutes =
    typeof windowMinutesRaw === "number" && Number.isFinite(windowMinutesRaw)
      ? Math.round(windowMinutesRaw)
      : null;

  const usedRaw = raw.usedPercent ?? raw.used_percent ?? null;
  const usedPercent =
    typeof usedRaw === "number" && Number.isFinite(usedRaw)
      ? Math.max(0, Math.min(100, Math.round(usedRaw * 10) / 10))
      : null;
  const remainingPercent = usedPercent !== null ? Math.max(0, Math.round((100 - usedPercent) * 10) / 10) : null;

  const resetsEpochRaw = raw.resetsAt ?? raw.resets_at ?? null;
  let resetsEpochSec =
    typeof resetsEpochRaw === "number" && Number.isFinite(resetsEpochRaw) && resetsEpochRaw > 0
      ? resetsEpochRaw
      : null;

  let confidence: "live" | "exact" | "estimated" = sourceMode === "live" ? "live" : "exact";
  if (sourceMode === "rollout" && resetsEpochSec !== null && windowMinutes && windowMinutes > 0) {
    const nowSec = nowMs / 1000;
    if (resetsEpochSec <= nowSec) {
      const windowSec = windowMinutes * 60;
      const cycles = Math.floor((nowSec - resetsEpochSec) / windowSec) + 1;
      resetsEpochSec += cycles * windowSec;
      confidence = "estimated";
    }
  }

  const kind = classifyWindowKind(windowMinutes);
  const previousObserved =
    kind === "five_hour" && sourceMode === "live" && profileId
      ? observedFiveHourResets.get(profileId) ?? null
      : null;

  const active =
    kind === "five_hour"
      ? confidence === "estimated"
        ? false
        : isCodexFiveHourWindowActive(
            { usedPercent, windowMinutes, resetsAtEpochSec: resetsEpochSec, previousObserved },
            nowMs
          )
      : Boolean(usedPercent !== null && usedPercent > 0);

  if (kind === "five_hour" && sourceMode === "live" && profileId && resetsEpochSec !== null) {
    if (
      !previousObserved ||
      Math.abs(previousObserved.resetsAtEpochSec - resetsEpochSec) > 1
    ) {
      observedFiveHourResets.set(profileId, {
        resetsAtEpochSec: resetsEpochSec,
        observedAtMs: nowMs
      });
    }
  }

  const exhausted = Boolean(
    (usedPercent !== null && usedPercent >= 100) ||
      (reachedType && reachedType === slot) ||
      reachedType === "rate_limit_reached"
  );

  return {
    label: formatWindowLabel(windowMinutes, slot === "primary" ? "Primary" : "Secondary"),
    groupId: "codex",
    groupName: "Codex",
    kind,
    windowMinutes,
    usedPercent,
    remainingPercent,
    resetsAt: resetsEpochSec !== null ? new Date(resetsEpochSec * 1000).toISOString() : null,
    active,
    exhausted,
    confidence
  };
}

function selectCodexBucket(
  response: RawAppServerRateLimitsResponse
): RawCodexRateLimitBucket | null {
  const byId = response.rateLimitsByLimitId;
  if (byId && typeof byId === "object") {
    if (byId.codex && (byId.codex.primary || byId.codex.secondary)) {
      return byId.codex;
    }
    for (const [key, bucket] of Object.entries(byId)) {
      if (key.toLowerCase() === "codex" && bucket) {
        return bucket;
      }
    }
    for (const bucket of Object.values(byId)) {
      if (bucket && bucket.primary) {
        return bucket;
      }
    }
  }
  return response.rateLimits ?? null;
}

export async function readCodexQuotaViaAppServer(
  codexExecutable: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 12_000
): Promise<RawAppServerRateLimitsResponse> {
  const launch = buildCliSpawnArgs(codexExecutable, ["app-server"]);
  return new Promise<RawAppServerRateLimitsResponse>((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";

    const finish = (err?: Error, value?: RawAppServerRateLimitsResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // ignore
      }
      if (err) {
        reject(err);
      } else {
        resolve(value!);
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`Codex app-server timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.on("error", (err) => finish(err));

    child.on("exit", (code) => {
      if (!settled) {
        finish(
          new Error(
            `Codex app-server exited early (code=${code}): ${stderrBuf.trim().slice(0, 240)}`
          )
        );
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString("utf8");
      }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: RawAppServerRateLimitsResponse;
            error?: { message?: string };
          };
          if (msg.id === 1) {
            if (msg.error) {
              finish(new Error(msg.error.message || "Codex app-server initialize failed"));
              return;
            }
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`);
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} })}\n`
            );
          } else if (msg.id === 2) {
            if (msg.error) {
              finish(new Error(msg.error.message || "account/rateLimits/read failed"));
              return;
            }
            if (!msg.result) {
              finish(new Error("Empty result from account/rateLimits/read"));
              return;
            }
            finish(undefined, msg.result);
            return;
          }
        } catch {
          // ignore non-JSON diagnostic lines
        }
      }
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          clientInfo: {
            name: "ai-multi-launcher",
            title: "AI Multi Launcher",
            version: "0.5.0"
          }
        }
      })}\n`
    );
  });
}

async function readTailUtf8(filePath: string, maxBytes = 524_288): Promise<string> {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    if (length <= 0) return "";
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const firstNewline = text.indexOf("\n");
      return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
    }
    return text;
  } finally {
    await handle.close();
  }
}

async function collectRolloutFiles(sessionsRoot: string, maxFiles = 24): Promise<string[]> {
  if (!(await pathExists(sessionsRoot))) {
    return [];
  }
  const found: Array<{ file: string; mtimeMs: number }> = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (
        entry.isFile() &&
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(".jsonl")
      ) {
        const stat = await fs.stat(fullPath).catch(() => null);
        if (stat) {
          found.push({ file: fullPath, mtimeMs: stat.mtimeMs });
        }
      }
    }
  }
  await walk(sessionsRoot);
  return found
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFiles)
    .map((item) => item.file);
}

/**
 * Reads the freshest Codex rate-limit snapshot from local rollout JSONL files.
 * Fixes the quota-aware-resumer bug where a trailing `limit_id: "premium"` event
 * (with `primary: null`) shadowed the real `limit_id: "codex"` 300-minute window.
 */
export async function readCodexQuotaFromRollouts(
  codexHome: string,
  nowMs = Date.now()
): Promise<{
  bucket: RawCodexRateLimitBucket;
  observedAt: string;
} | null> {
  const files = await collectRolloutFiles(path.join(codexHome, "sessions"));
  let best: { bucket: RawCodexRateLimitBucket; observedMs: number; observedAt: string } | null =
    null;

  for (const file of files) {
    const text = await readTailUtf8(file).catch(() => "");
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) continue;
      try {
        const event = JSON.parse(line) as {
          timestamp?: string;
          payload?: { type?: string; rate_limits?: RawCodexRateLimitBucket };
        };
        if (event.payload?.type !== "token_count" || !event.payload.rate_limits) continue;
        const rl = event.payload.rate_limits;
        const limitId = (rl.limit_id ?? rl.limitId ?? "").toLowerCase();
        // Skip empty secondary buckets such as limit_id="premium" with primary=null
        if (limitId && limitId !== "codex" && !rl.primary) {
          continue;
        }
        if (!rl.primary && !rl.secondary) {
          continue;
        }
        const tsMs = event.timestamp ? Date.parse(event.timestamp) : Number.NaN;
        if (Number.isNaN(tsMs)) continue;
        if (!best || tsMs > best.observedMs) {
          best = {
            bucket: rl,
            observedMs: tsMs,
            observedAt: new Date(tsMs).toISOString()
          };
        }
        // Only break once we have found a real `codex` bucket with primary window in this file
        if ((limitId === "codex" || !limitId) && rl.primary) {
          break;
        }
      } catch {
        // skip malformed lines
      }
    }
  }

  if (!best) return null;
  void nowMs;
  return { bucket: best.bucket, observedAt: best.observedAt };
}

function buildSnapshotFromBucket(
  profile: ProfileRecord,
  account: { email: string | null; label: string | null },
  bucket: RawCodexRateLimitBucket,
  source: "codex_app_server" | "codex_rollout",
  observedAt: string,
  extra: { ordinaryUsageAllowed?: boolean | null; resetCreditsAvailable?: number } = {},
  nowMs = Date.now()
): ProfileQuotaSnapshot {
  const reached = bucket.rateLimitReachedType ?? bucket.rate_limit_reached_type ?? null;
  const sourceMode = source === "codex_app_server" ? "live" : "rollout";
  const windows: QuotaWindowSnapshot[] = [];

  const primary = normalizeWindow(
    bucket.primary,
    "primary",
    reached,
    sourceMode,
    nowMs,
    profile.id
  );
  if (primary) windows.push(primary);
  const secondary = normalizeWindow(
    bucket.secondary,
    "secondary",
    reached,
    sourceMode,
    nowMs,
    profile.id
  );
  if (secondary) windows.push(secondary);

  const fiveHourWindow = windows.find((w) => w.kind === "five_hour") ?? null;
  const planType = bucket.planType ?? bucket.plan_type ?? null;
  const supportsFiveHourPrewarm = Boolean(fiveHourWindow);
  const hasActiveFiveHourWindow = Boolean(fiveHourWindow?.active);

  let reason: string | undefined;
  if (!fiveHourWindow && primary && primary.windowMinutes && primary.windowMinutes !== FIVE_HOUR_MINUTES) {
    reason = `当前账号主窗口为 ${primary.label}（${planType ?? "unknown"}），不含 5 小时滚动窗口。`;
  }

  return {
    profileId: profile.id,
    profileName: profile.name,
    engine: "codex",
    authMode: profile.auth.mode,
    accountEmail: account.email,
    accountLabel: account.label,
    available: windows.length > 0,
    source,
    planType,
    ordinaryUsageAllowed: extra.ordinaryUsageAllowed ?? null,
    resetCreditsAvailable: extra.resetCreditsAvailable ?? 0,
    supportsFiveHourPrewarm,
    hasActiveFiveHourWindow,
    observedAt,
    fetchedAt: new Date(nowMs).toISOString(),
    windows,
    reason
  };
}

export async function readCodexProfileQuota(
  profile: ProfileRecord,
  options: {
    codexExecutable?: string | null;
    skipLiveRpc?: boolean;
    nowMs?: number;
  } = {}
): Promise<ProfileQuotaSnapshot> {
  const nowMs = options.nowMs ?? Date.now();
  const account = await detectProfileAccountIdentity(profile);

  if (profile.auth.mode !== "chatgpt_account") {
    return {
      profileId: profile.id,
      profileName: profile.name,
      engine: "codex",
      authMode: profile.auth.mode,
      accountEmail: account.email,
      accountLabel: account.label,
      available: false,
      source: "unsupported",
      planType: null,
      ordinaryUsageAllowed: null,
      resetCreditsAvailable: 0,
      supportsFiveHourPrewarm: false,
      hasActiveFiveHourWindow: false,
      observedAt: null,
      fetchedAt: new Date(nowMs).toISOString(),
      windows: [],
      reason: "API Key / 第三方接口按量计费，不适用 ChatGPT 5 小时配额窗口。"
    };
  }

  const hasAuth = await pathExists(path.join(profile.paths.profileHome, "auth.json"));
  let rpcError: string | null = null;

  if (!options.skipLiveRpc && hasAuth) {
    const resolvedCli = options.codexExecutable
      ? { path: options.codexExecutable }
      : await resolveCodexCliExecutable();
    if (resolvedCli.path) {
      try {
        const env = buildIsolatedCodexCliEnv(profile);
        const live = await readCodexQuotaViaAppServer(resolvedCli.path, env);
        const bucket = selectCodexBucket(live);
        if (bucket && (bucket.primary || bucket.secondary)) {
          return buildSnapshotFromBucket(
            profile,
            account,
            bucket,
            "codex_app_server",
            new Date(nowMs).toISOString(),
            {
              ordinaryUsageAllowed: live.ordinaryUsageAllowed ?? null,
              resetCreditsAvailable: live.rateLimitResetCredits?.availableCount ?? 0
            },
            nowMs
          );
        }
      } catch (err) {
        rpcError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // Fallback: read local rollout-*.jsonl filtered strictly for limit_id="codex"
  const rollout = await readCodexQuotaFromRollouts(profile.paths.profileHome, nowMs);
  if (rollout) {
    const snap = buildSnapshotFromBucket(
      profile,
      account,
      rollout.bucket,
      "codex_rollout",
      rollout.observedAt,
      {},
      nowMs
    );
    if (rpcError && !snap.reason) {
      snap.reason = `实时查询回退到本地缓存（${rpcError.slice(0, 120)}）`;
    }
    return snap;
  }

  return {
    profileId: profile.id,
    profileName: profile.name,
    engine: "codex",
    authMode: profile.auth.mode,
    accountEmail: account.email,
    accountLabel: account.label,
    available: false,
    source: "unavailable",
    planType: null,
    ordinaryUsageAllowed: null,
    resetCreditsAvailable: 0,
    supportsFiveHourPrewarm: false,
    hasActiveFiveHourWindow: false,
    observedAt: null,
    fetchedAt: new Date(nowMs).toISOString(),
    windows: [],
    reason: !hasAuth
      ? "该配置尚未登录 ChatGPT 账号，请先打开窗口完成登录。"
      : rpcError
        ? `未能读取实时额度（${rpcError.slice(0, 140)}），且本地暂无会话记录。`
        : "未找到本地 Codex 额度数据，请先运行一次对话或检查网络连接。"
  };
}

interface RawModelsCacheDoc {
  models?: Array<{
    slug?: string;
    display_name?: string;
    description?: string;
    visibility?: string;
    supported_reasoning_levels?: Array<{ effort?: string }>;
  }>;
}

export function selectRecommendedCodexPrewarmModel(models: CodexCatalogModelItem[]): string {
  // 1. Prefer newest non-legacy Luna model (e.g. gpt-6-luna)
  const activeLuna = models.find((m) => !m.isLegacy && /luna/i.test(m.slug));
  if (activeLuna) return activeLuna.slug;

  // 2. Next prefer any non-legacy lightweight model (mini / nano / flash / lite)
  const activeLite = models.find((m) => !m.isLegacy && /(mini|nano|flash|lite)/i.test(m.slug));
  if (activeLite) return activeLite.slug;

  // 3. Fallback to any visible Luna model
  const anyLuna = models.find((m) => /luna/i.test(m.slug));
  if (anyLuna) return anyLuna.slug;

  return models[0]?.slug ?? DEFAULT_RECOMMENDED_MODEL;
}

export async function readCodexModelsCatalog(
  candidateCodexHomes: string[]
): Promise<CodexModelsCatalogResult> {
  const checked = new Set<string>();
  const homes = [...candidateCodexHomes, getDefaultCodexHome()];

  for (const home of homes) {
    if (!home) continue;
    const cacheFile = path.join(home, "models_cache.json");
    const norm = path.resolve(cacheFile).toLowerCase();
    if (checked.has(norm)) continue;
    checked.add(norm);
    if (!(await pathExists(cacheFile))) continue;

    const doc = await readJsonFile<RawModelsCacheDoc>(cacheFile, {});
    if (!Array.isArray(doc.models) || doc.models.length === 0) continue;

    const models: CodexCatalogModelItem[] = doc.models
      .filter((m) => typeof m.slug === "string" && m.slug.trim() && m.visibility === "list")
      .map((m) => {
        const description = typeof m.description === "string" ? m.description.trim() : "";
        const efforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
              .map((lvl) => lvl.effort)
              .filter((e): e is string => typeof e === "string" && Boolean(e.trim()))
          : ["low", "medium", "high"];
        return {
          slug: m.slug!.trim(),
          displayName: (m.display_name || m.slug!).trim(),
          description,
          isLegacy: /\blegacy\b/i.test(description),
          efforts
        };
      });

    if (models.length > 0) {
      return {
        models,
        recommendedModel: selectRecommendedCodexPrewarmModel(models),
        sourcePath: cacheFile
      };
    }
  }

  const fallbackModels: CodexCatalogModelItem[] = [
    {
      slug: "gpt-6-luna",
      displayName: "GPT-6-Luna",
      description: "Fast and affordable model for easier tasks.",
      isLegacy: false,
      efforts: ["low", "medium", "high", "xhigh", "max"]
    },
    {
      slug: "gpt-6.2-sol",
      displayName: "GPT-6.2-Sol",
      description: "Fast, go-to model for coding and everyday work.",
      isLegacy: false,
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra"]
    }
  ];

  return {
    models: fallbackModels,
    recommendedModel: DEFAULT_RECOMMENDED_MODEL,
    sourcePath: null
  };
}
