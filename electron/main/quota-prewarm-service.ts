import { randomUUID } from "node:crypto";
import type {
  CodexModelsCatalogResult,
  EngineType,
  PrewarmConfigState,
  PrewarmRunEntry,
  ProfileQuotaSnapshot,
  UpdateEngineAutoPrewarmInput
} from "../../src/shared/types.js";
import { readAntigravityProfileQuota } from "./antigravity-quota.js";
import { readCodexModelsCatalog, readCodexProfileQuota } from "./codex-quota.js";
import {
  runAntigravityProfilePrewarm,
  runCodexProfilePrewarm,
  type PrewarmRunnerDeps
} from "./prewarm-runner.js";
import {
  deleteWindowsScheduledTask,
  isWithinActiveHours,
  syncEngineAutoPrewarmSchedule
} from "./prewarm-scheduler.js";
import {
  loadPrewarmState,
  recordAutoPrewarmSweep,
  updateAutoPrewarmSchedulerMetadata,
  updateEngineAutoPrewarmRecord
} from "./prewarm-store.js";
import { findProfile, listProfiles } from "./registry.js";

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const activeSweeps = new Set<EngineType>();

export async function getProfileQuota(profileId: string): Promise<ProfileQuotaSnapshot> {
  const profile = await findProfile(profileId);
  if (!profile) {
    throw new Error(`Profile not found: ${profileId}`);
  }
  if (profile.engine === "codex") {
    return readCodexProfileQuota(profile);
  }
  return readAntigravityProfileQuota(profile);
}

export async function getAllQuotas(
  options: { engine?: EngineType; profileIds?: string[] } = {}
): Promise<ProfileQuotaSnapshot[]> {
  const all = await listProfiles(false);
  const idSet = options.profileIds?.length ? new Set(options.profileIds) : null;
  const targets = all.filter((p) => {
    if (options.engine && p.engine !== options.engine) return false;
    if (idSet && !idSet.has(p.id)) return false;
    return true;
  });

  const results: ProfileQuotaSnapshot[] = [];
  const batchSize = 4;
  for (let i = 0; i < targets.length; i += batchSize) {
    const chunk = targets.slice(i, i + batchSize);
    const chunkResults = await Promise.all(
      chunk.map((profile) =>
        profile.engine === "codex"
          ? readCodexProfileQuota(profile)
          : readAntigravityProfileQuota(profile)
      )
    );
    results.push(...chunkResults);
  }
  return results;
}

export async function listCodexAvailableModels(
  profileId?: string
): Promise<CodexModelsCatalogResult> {
  const homes: string[] = [];
  if (profileId) {
    const specific = await findProfile(profileId);
    if (specific?.engine === "codex") {
      homes.push(specific.paths.profileHome);
    }
  }
  const codexProfiles = (await listProfiles(false)).filter((p) => p.engine === "codex");
  for (const p of codexProfiles) {
    homes.push(p.paths.profileHome);
  }
  return readCodexModelsCatalog(homes);
}

export async function getPrewarmState(): Promise<PrewarmConfigState> {
  return loadPrewarmState();
}

export async function syncAllPrewarmSchedules(): Promise<PrewarmConfigState> {
  let state = await loadPrewarmState();
  // Clean up any legacy v1 per-policy Windows tasks if present
  for (const legacy of state.policies) {
    if (legacy.taskName) {
      await deleteWindowsScheduledTask(legacy.taskName);
    }
  }
  for (const engine of ["codex", "antigravity"] as const) {
    const syncRes = await syncEngineAutoPrewarmSchedule(state.autoPrewarm[engine]);
    state = await updateAutoPrewarmSchedulerMetadata(engine, {
      taskName: syncRes.taskName,
      schedulerState: syncRes.schedulerState,
      schedulerMessage: syncRes.schedulerMessage
    });
  }
  return state;
}

export async function saveEngineAutoPrewarmConfig(
  input: UpdateEngineAutoPrewarmInput
): Promise<PrewarmConfigState> {
  const { config } = await updateEngineAutoPrewarmRecord(input);
  const syncRes = await syncEngineAutoPrewarmSchedule(config);
  return updateAutoPrewarmSchedulerMetadata(input.engine, {
    taskName: syncRes.taskName,
    schedulerState: syncRes.schedulerState,
    schedulerMessage: syncRes.schedulerMessage
  });
}

/**
 * Automatic 5h window keep-alive sweep for an engine.
 * Scans all active profiles, skips already-active / non-5h / weekly-exhausted / cooldown accounts,
 * and activates ONLY stalled 5h windows with minimal token usage and zero chat-history clutter.
 */
export async function runEngineAutoPrewarmSweep(
  engine: EngineType,
  options: {
    ignoreEnabledFlag?: boolean;
    ignoreActiveHours?: boolean;
    ignoreCooldown?: boolean;
    now?: Date;
    deps?: PrewarmRunnerDeps;
  } = {}
): Promise<{
  state: PrewarmConfigState;
  runs: PrewarmRunEntry[];
  quotas: ProfileQuotaSnapshot[];
}> {
  if (activeSweeps.has(engine)) {
    const [state, quotas] = await Promise.all([loadPrewarmState(), getAllQuotas({ engine })]);
    return { state, runs: [], quotas };
  }

  activeSweeps.add(engine);
  try {
    const now = options.now ?? new Date();
    const state = await loadPrewarmState();
    const config = state.autoPrewarm[engine];

    if (!options.ignoreEnabledFlag && !config.enabled) {
      const quotas = await getAllQuotas({ engine });
      return { state, runs: [], quotas };
    }

    if (!options.ignoreActiveHours && !isWithinActiveHours(config, now)) {
      const quotas = await getAllQuotas({ engine });
      return { state, runs: [], quotas };
    }

    const profiles = (await listProfiles(false)).filter((p) => p.engine === engine);
    const readQuota = (p: (typeof profiles)[number]) =>
      engine === "codex"
        ? (options.deps?.readCodexQuota ?? readCodexProfileQuota)(p)
        : (options.deps?.readAgyQuota ?? readAntigravityProfileQuota)(p);

    const initialQuotas = await Promise.all(profiles.map((p) => readQuota(p)));
    const latestQuotaMap = new Map<string, ProfileQuotaSnapshot>();
    for (const q of initialQuotas) {
      latestQuotaMap.set(q.profileId, q);
    }

    const sleep = options.deps?.sleep ?? defaultSleep;
    const runs: PrewarmRunEntry[] = [];
    const attemptedIds: string[] = [];
    const cooldownMs = Math.max(5, config.cooldownMinutes) * 60_000;

    // Identify ONLY profiles whose 5h window is currently stalled / idle
    const stalledProfiles = profiles.filter((p) => {
      const q = latestQuotaMap.get(p.id);
      if (!q || !q.available || !q.supportsFiveHourPrewarm) return false;
      if (q.hasActiveFiveHourWindow) return false;
      if (q.ordinaryUsageAllowed === false) return false;
      const weekly = q.windows.find((w) => w.kind === "weekly");
      if (weekly && weekly.remainingPercent !== null && weekly.remainingPercent <= 0) return false;
      return true;
    });

    for (let i = 0; i < stalledProfiles.length; i++) {
      const profile = stalledProfiles[i];
      const lastAttemptIso = state.lastAttemptByProfile[profile.id];
      if (!options.ignoreCooldown && lastAttemptIso) {
        const elapsed = now.getTime() - Date.parse(lastAttemptIso);
        if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < cooldownMs) {
          runs.push({
            id: randomUUID(),
            policyId: `auto-${engine}`,
            policyName: "自动防 5h 停滞",
            profileId: profile.id,
            profileName: profile.name,
            engine,
            groupId: engine === "codex" ? "codex" : config.antigravityGroups[0] ?? "gemini",
            model: config.model,
            startedAt: now.toISOString(),
            finishedAt: new Date().toISOString(),
            outcome: "skipped_cooldown",
            message: `距上次自动尝试不足 ${config.cooldownMinutes} 分钟，冷却保护中。`
          });
          continue;
        }
      }

      attemptedIds.push(profile.id);
      if (engine === "codex") {
        const { run, latestQuota } = await runCodexProfilePrewarm(
          profile,
          {
            id: "auto-codex",
            name: "自动防 5h 停滞",
            model: config.model || "gpt-6-luna",
            reasoningEffort: config.reasoningEffort,
            message: config.message,
            skipIfActive: true,
            compactSystemPrompt: config.compactSystemPrompt
          },
          options.deps
        );
        runs.push(run);
        latestQuotaMap.set(profile.id, latestQuota);
      } else {
        const { runs: agyRuns, latestQuota } = await runAntigravityProfilePrewarm(
          profile,
          {
            id: "auto-antigravity",
            name: "自动防 5h 停滞",
            reasoningEffort: config.reasoningEffort,
            message: config.message,
            skipIfActive: true,
            antigravityGroups: config.antigravityGroups,
            antigravityModels: config.antigravityModels,
            autoCleanSession: config.autoCleanSession
          },
          options.deps
        );
        runs.push(...agyRuns);
        latestQuotaMap.set(profile.id, latestQuota);
      }

      if (i < stalledProfiles.length - 1 && config.staggerSeconds > 0) {
        await sleep(config.staggerSeconds * 1000);
      }
    }

    const sentCount = runs.filter((r) => r.outcome === "sent").length;
    const failCount = runs.filter((r) => r.outcome === "failed").length;
    const summary =
      stalledProfiles.length === 0
        ? "全部 5h 账号均在计时中，无需预热"
        : `自动激活 ${sentCount} 个空闲账号${failCount > 0 ? ` · 失败 ${failCount}` : ""}`;

    const nextState = await recordAutoPrewarmSweep(
      engine,
      runs.filter((r) => r.outcome === "sent" || r.outcome === "failed"),
      summary,
      attemptedIds
    );

    return {
      state: nextState,
      runs,
      quotas: profiles.map((p) => latestQuotaMap.get(p.id)!).filter(Boolean)
    };
  } finally {
    activeSweeps.delete(engine);
  }
}

export async function runAutoPrewarmSweepAllOrSingle(
  engine?: EngineType
): Promise<{
  state: PrewarmConfigState;
  runs: PrewarmRunEntry[];
  quotas: ProfileQuotaSnapshot[];
}> {
  if (engine) {
    const res = await runEngineAutoPrewarmSweep(engine, {
      ignoreEnabledFlag: true,
      ignoreActiveHours: true,
      ignoreCooldown: true
    });
    const allQuotas = await getAllQuotas();
    return { state: res.state, runs: res.runs, quotas: allQuotas };
  }

  const currentState = await loadPrewarmState();
  const enginesToRun: EngineType[] = [];
  if (currentState.autoPrewarm.codex.enabled) enginesToRun.push("codex");
  if (currentState.autoPrewarm.antigravity.enabled) enginesToRun.push("antigravity");
  if (enginesToRun.length === 0) enginesToRun.push("codex");

  const allRuns: PrewarmRunEntry[] = [];
  let latestState = currentState;
  for (const eng of enginesToRun) {
    const res = await runEngineAutoPrewarmSweep(eng, {
      ignoreEnabledFlag: true,
      ignoreActiveHours: true,
      ignoreCooldown: true
    });
    latestState = res.state;
    allRuns.push(...res.runs);
  }
  const quotas = await getAllQuotas();
  return { state: latestState, runs: allRuns, quotas };
}

let inAppStartupTimer: ReturnType<typeof setTimeout> | null = null;
let inAppPollTimer: ReturnType<typeof setInterval> | null = null;

async function tickInAppAutoPrewarm(now = new Date()): Promise<void> {
  const state = await loadPrewarmState().catch(() => null);
  if (!state) return;

  for (const engine of ["codex", "antigravity"] as const) {
    const cfg = state.autoPrewarm[engine];
    if (!cfg.enabled) continue;
    if (!isWithinActiveHours(cfg, now)) continue;
    const intervalMs = Math.max(5, cfg.intervalMinutes) * 60_000;
    const lastMs = cfg.lastSweepAt ? Date.parse(cfg.lastSweepAt) : NaN;
    const due = !Number.isFinite(lastMs) || now.getTime() - lastMs >= intervalMs;
    if (!due) continue;
    await runEngineAutoPrewarmSweep(engine, { now }).catch(() => undefined);
  }
}

/**
 * Starts the built-in main-process keep-alive loop (runs every 60s while the manager is open).
 * Works seamlessly both as a fallback when Windows Task Scheduler is unavailable and in tandem
 * with Windows Task Scheduler (shared `lastSweepAt` + per-profile cooldown prevents duplicates).
 */
export function startInAppAutoPrewarmTimer(): void {
  stopInAppAutoPrewarmTimer();
  inAppStartupTimer = setTimeout(() => {
    void tickInAppAutoPrewarm();
  }, 8_000);
  inAppStartupTimer.unref?.();

  inAppPollTimer = setInterval(() => {
    void tickInAppAutoPrewarm();
  }, 60_000);
  inAppPollTimer.unref?.();
}

export function stopInAppAutoPrewarmTimer(): void {
  if (inAppStartupTimer) {
    clearTimeout(inAppStartupTimer);
    inAppStartupTimer = null;
  }
  if (inAppPollTimer) {
    clearInterval(inAppPollTimer);
    inAppPollTimer = null;
  }
}
