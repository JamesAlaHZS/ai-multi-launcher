import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  ProfileQuotaSnapshot,
  ProfileRecord,
  QuotaWindowSnapshot
} from "../../src/shared/types.js";
import { detectProfileAccountIdentity } from "./account-identity.js";
import {
  buildCliSpawnArgs,
  buildIsolatedAgyCliEnv,
  resolveAgyCliExecutable
} from "./cli-resolver.js";

const execFileAsync = promisify(execFile);

function normalizeGroupId(name: string): { groupId: string; groupName: string } {
  const lower = name.toLowerCase();
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("partner") || lower.includes("anthropic")) {
    return { groupId: "claude_gpt", groupName: "Claude / GPT" };
  }
  if (lower.includes("gemini")) {
    return { groupId: "gemini", groupName: "Gemini" };
  }
  return {
    groupId: lower.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "antigravity",
    groupName: name.trim() || "Antigravity"
  };
}

function parsePercent(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Handle 0..1 fractions vs 0..100 percentages
    const normalized = value > 0 && value <= 1 ? value * 100 : value;
    return Math.max(0, Math.min(100, Math.round(normalized * 10) / 10));
  }
  if (typeof value === "string") {
    const cleaned = value.trim().replace(/%$/, "");
    const num = Number(cleaned);
    if (Number.isFinite(num)) {
      return Math.max(0, Math.min(100, Math.round(num * 10) / 10));
    }
  }
  return null;
}

function parseResetIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value.trim());
    if (!Number.isNaN(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return null;
}

function inferWindowKind(
  row: Record<string, unknown>
): { kind: "five_hour" | "weekly" | "other"; windowMinutes: number | null; label: string } {
  const minsRaw = row.window_minutes ?? row.windowMinutes ?? row.window_duration_mins;
  if (typeof minsRaw === "number" && Number.isFinite(minsRaw)) {
    const mins = Math.round(minsRaw);
    if (mins === 300) return { kind: "five_hour", windowMinutes: 300, label: "5h" };
    if (mins === 10080) return { kind: "weekly", windowMinutes: 10080, label: "Weekly" };
    return { kind: "other", windowMinutes: mins, label: `${mins}m` };
  }

  const descriptor = String(
    row.limit ?? row.limit_type ?? row.limitType ?? row.window ?? row.period ?? row.interval ?? ""
  ).toLowerCase();

  if (descriptor.includes("5") || descriptor.includes("five") || descriptor.includes("300")) {
    return { kind: "five_hour", windowMinutes: 300, label: "5h" };
  }
  if (descriptor.includes("week") || descriptor.includes("7d") || descriptor.includes("10080")) {
    return { kind: "weekly", windowMinutes: 10080, label: "Weekly" };
  }
  return { kind: "other", windowMinutes: null, label: descriptor || "Quota" };
}

function extractRawRows(parsed: unknown): Record<string, unknown>[] {
  if (Array.isArray(parsed)) {
    return parsed.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
  }
  if (!parsed || typeof parsed !== "object") {
    return [];
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of ["quotas", "limits", "model_quotas", "modelQuotas", "groups", "model_groups", "modelGroups", "rows", "items"]) {
    if (Array.isArray(obj[key])) {
      return (obj[key] as unknown[]).filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object")
      );
    }
  }
  return [];
}

/**
 * Defensively parses `agy usage --json` output into normalized quota windows.
 */
export function parseAgyUsageJson(
  rawStdout: string,
  nowMs = Date.now()
): {
  planType: string | null;
  windows: QuotaWindowSnapshot[];
} {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return { planType: null, windows: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Handle stream-json or leading warnings before JSON payload
    const firstBrace = trimmed.indexOf("{");
    const firstBracket = trimmed.indexOf("[");
    const startIdx =
      firstBrace >= 0 && firstBracket >= 0
        ? Math.min(firstBrace, firstBracket)
        : Math.max(firstBrace, firstBracket);
    if (startIdx < 0) {
      return { planType: null, windows: [] };
    }
    parsed = JSON.parse(trimmed.slice(startIdx));
  }

  const rootObj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
  const planTypeRaw = rootObj?.plan ?? rootObj?.plan_type ?? rootObj?.planType ?? rootObj?.tier;
  const planType = typeof planTypeRaw === "string" && planTypeRaw.trim() ? planTypeRaw.trim() : null;

  const rows = extractRawRows(parsed);
  const windows: QuotaWindowSnapshot[] = [];

  for (const row of rows) {
    const rawGroup = String(
      row.model_group ?? row.modelGroup ?? row.group ?? row.group_name ?? row.groupName ?? row.name ?? "Gemini"
    );
    const { groupId, groupName } = normalizeGroupId(rawGroup);

    // Handle nested windows inside a group object (e.g., { group: "Gemini", windows: [...] })
    if (Array.isArray(row.windows) || Array.isArray(row.limits)) {
      const subRows = ((row.windows ?? row.limits) as unknown[]).filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object")
      );
      for (const sub of subRows) {
        const w = buildAgyWindow(groupId, groupName, sub, nowMs);
        if (w) windows.push(w);
      }
      continue;
    }

    const w = buildAgyWindow(groupId, groupName, row, nowMs);
    if (w) windows.push(w);
  }

  return { planType, windows };
}

function buildAgyWindow(
  groupId: string,
  groupName: string,
  row: Record<string, unknown>,
  nowMs: number
): QuotaWindowSnapshot | null {
  const { kind, windowMinutes, label } = inferWindowKind(row);

  let remainingPercent = parsePercent(
    row.remaining_percent ??
      row.remainingPercent ??
      row.remaining_fraction ??
      row.remainingFraction ??
      row.remaining ??
      row.left_percent ??
      row.leftPercent
  );
  let usedPercent = parsePercent(row.used_percent ?? row.usedPercent ?? row.used);

  if (remainingPercent !== null && usedPercent === null) {
    usedPercent = Math.max(0, Math.round((100 - remainingPercent) * 10) / 10);
  } else if (usedPercent !== null && remainingPercent === null) {
    remainingPercent = Math.max(0, Math.round((100 - usedPercent) * 10) / 10);
  }

  const resetsAt = parseResetIso(
    row.resets_at ?? row.resetsAt ?? row.reset_at ?? row.resetAt ?? row.reset_time ?? row.resetTime
  );

  if (remainingPercent === null && usedPercent === null && !resetsAt) {
    return null;
  }

  let active = false;
  if (kind === "five_hour") {
    if (usedPercent !== null && usedPercent > 0) {
      active = true;
    } else if (resetsAt) {
      const remSec = (Date.parse(resetsAt) - nowMs) / 1000;
      active = remSec > 0 && remSec < 300 * 60 - 90;
    }
  } else {
    active = Boolean(usedPercent !== null && usedPercent > 0);
  }

  return {
    label: `${groupName} ${label}`,
    groupId,
    groupName,
    kind,
    windowMinutes,
    usedPercent,
    remainingPercent,
    resetsAt,
    active,
    exhausted: Boolean(
      (remainingPercent !== null && remainingPercent <= 0) ||
        (usedPercent !== null && usedPercent >= 100)
    ),
    confidence: "live"
  };
}

export async function readAntigravityProfileQuota(
  profile: ProfileRecord,
  options: { agyExecutable?: string | null; nowMs?: number } = {}
): Promise<ProfileQuotaSnapshot> {
  const nowMs = options.nowMs ?? Date.now();
  const account = await detectProfileAccountIdentity(profile);

  if (profile.auth.mode !== "google_account") {
    return {
      profileId: profile.id,
      profileName: profile.name,
      engine: "antigravity",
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
      reason: "Gemini API Key / 自定义网关不计入 Google Antigravity 订阅配额窗口。"
    };
  }

  const resolvedCli = options.agyExecutable
    ? { path: options.agyExecutable }
    : await resolveAgyCliExecutable();

  if (!resolvedCli.path) {
    return {
      profileId: profile.id,
      profileName: profile.name,
      engine: "antigravity",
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
      reason:
        "未检测到官方 Antigravity CLI (`agy`)。安装 agy CLI 后即可在此零消耗实时查看 Gemini / Claude 额度。"
    };
  }

  try {
    const env = buildIsolatedAgyCliEnv(profile);
    const launch = buildCliSpawnArgs(resolvedCli.path, ["usage", "--json"]);
    const { stdout } = await execFileAsync(launch.command, launch.args, {
      env,
      timeout: 15_000,
      windowsHide: true
    });
    const parsed = parseAgyUsageJson(stdout, nowMs);
    const fiveHourWindows = parsed.windows.filter((w) => w.kind === "five_hour");

    return {
      profileId: profile.id,
      profileName: profile.name,
      engine: "antigravity",
      authMode: profile.auth.mode,
      accountEmail: account.email,
      accountLabel: account.label,
      available: parsed.windows.length > 0,
      source: "agy_cli",
      planType: parsed.planType,
      ordinaryUsageAllowed: null,
      resetCreditsAvailable: 0,
      supportsFiveHourPrewarm: fiveHourWindows.length > 0,
      hasActiveFiveHourWindow: fiveHourWindows.some((w) => w.active),
      observedAt: new Date(nowMs).toISOString(),
      fetchedAt: new Date(nowMs).toISOString(),
      windows: parsed.windows,
      reason:
        parsed.windows.length === 0
          ? "agy usage 未返回可用额度窗口（请确认该配置已在 Antigravity 或 agy login 完成登录）。"
          : fiveHourWindows.length === 0
            ? "当前套餐仅含每周刷新窗口，无 5 小时滚动窗口。"
            : undefined
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      profileId: profile.id,
      profileName: profile.name,
      engine: "antigravity",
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
      reason: `调用 agy usage 失败：${msg.slice(0, 160)}`
    };
  }
}
