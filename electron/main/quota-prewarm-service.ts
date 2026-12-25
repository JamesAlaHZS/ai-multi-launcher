import type {
  CodexModelsCatalogResult,
  EngineType,
  PrewarmConfigState,
  PrewarmPolicy,
  PrewarmRunEntry,
  ProfileQuotaSnapshot,
  RunProfilePrewarmInput,
  UpsertPrewarmPolicyInput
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
  syncPolicySystemSchedule
} from "./prewarm-scheduler.js";
import {
  appendPrewarmRuns,
  DEFAULT_PREWARM_MESSAGE,
  deletePrewarmPolicyRecord,
  loadPrewarmState,
  updatePolicySchedulerMetadata,
  updatePrewarmMasterToggles,
  upsertPrewarmPolicyRecord
} from "./prewarm-store.js";
import { findProfile, listProfiles } from "./registry.js";

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

  // Fetch in small concurrent batches (4 at a time) so launching many CLI helpers stays snappy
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

function isEngineMasterEnabled(state: PrewarmConfigState, engine: EngineType): boolean {
  return engine === "codex" ? state.codexPrewarmEnabled : state.antigravityPrewarmEnabled;
}

export async function syncAllPrewarmSchedules(): Promise<PrewarmConfigState> {
  let state = await loadPrewarmState();
  for (const policy of state.policies) {
    const masterEnabled = isEngineMasterEnabled(state, policy.engine);
    const res = await syncPolicySystemSchedule(policy, masterEnabled);
    state = await updatePolicySchedulerMetadata(policy.id, {
      taskName: res.taskName,
      schedulerState: res.schedulerState,
      schedulerMessage: res.schedulerMessage
    });
  }
  return state;
}

export async function setPrewarmMasterToggles(patch: {
  codexPrewarmEnabled?: boolean;
  antigravityPrewarmEnabled?: boolean;
}): Promise<PrewarmConfigState> {
  await updatePrewarmMasterToggles(patch);
  return syncAllPrewarmSchedules();
}

export async function savePrewarmPolicy(
  input: UpsertPrewarmPolicyInput
): Promise<{ state: PrewarmConfigState; policy: PrewarmPolicy }> {
  const { state: afterSave, policy } = await upsertPrewarmPolicyRecord(input);
  const masterEnabled = isEngineMasterEnabled(afterSave, policy.engine);
  const syncRes = await syncPolicySystemSchedule(policy, masterEnabled);
  const finalState = await updatePolicySchedulerMetadata(policy.id, {
    taskName: syncRes.taskName,
    schedulerState: syncRes.schedulerState,
    schedulerMessage: syncRes.schedulerMessage
  });
  const updatedPolicy = finalState.policies.find((p) => p.id === policy.id) ?? policy;
  return { state: finalState, policy: updatedPolicy };
}

export async function removePrewarmPolicy(policyId: string): Promise<PrewarmConfigState> {
  const { state, removed } = await deletePrewarmPolicyRecord(policyId);
  if (removed?.taskName) {
    await deleteWindowsScheduledTask(removed.taskName);
  }
  return state;
}

export async function executePrewarmPolicy(
  policyId: string,
  options: { respectMasterToggle?: boolean; deps?: PrewarmRunnerDeps } = {}
): Promise<{ state: PrewarmConfigState; runs: PrewarmRunEntry[] }> {
  const state = await loadPrewarmState();
  const policy = state.policies.find((p) => p.id === policyId);
  if (!policy) {
    throw new Error(`未找到预热策略：${policyId}`);
  }

  const respectMaster = options.respectMasterToggle !== false;
  const masterEnabled = isEngineMasterEnabled(state, policy.engine);
  if (respectMaster && (!masterEnabled || !policy.enabled)) {
    return { state, runs: [] };
  }

  const sleep = options.deps?.sleep ?? defaultSleep;
  const runs: PrewarmRunEntry[] = [];

  for (let i = 0; i < policy.profileIds.length; i++) {
    const profileId = policy.profileIds[i];
    const profile = await findProfile(profileId);
    if (!profile || profile.status !== "active" || profile.engine !== policy.engine) {
      continue;
    }

    if (policy.engine === "codex") {
      const { run } = await runCodexProfilePrewarm(profile, policy, options.deps);
      runs.push(run);
    } else {
      const { runs: groupRuns } = await runAntigravityProfilePrewarm(
        profile,
        policy,
        options.deps
      );
      runs.push(...groupRuns);
    }

    if (i < policy.profileIds.length - 1 && policy.staggerSeconds > 0) {
      await sleep(policy.staggerSeconds * 1000);
    }
  }

  const sentCount = runs.filter((r) => r.outcome === "sent").length;
  const skipCount = runs.filter((r) => r.outcome.startsWith("skipped_")).length;
  const failCount = runs.filter((r) => r.outcome === "failed").length;
  const summary = `完成：激活 ${sentCount} · 跳过 ${skipCount} · 失败 ${failCount}`;

  let nextState = await appendPrewarmRuns(policy.id, runs, summary);

  // One-time policy disables itself and removes its scheduled task after running
  if (policy.scheduleMode === "once") {
    if (policy.taskName) {
      await deleteWindowsScheduledTask(policy.taskName);
    }
    nextState = await updatePolicySchedulerMetadata(policy.id, {
      taskName: policy.taskName,
      enabled: false,
      schedulerState: "unscheduled",
      schedulerMessage: "单次预热已执行完毕并清理计划任务。"
    });
  }

  return { state: nextState, runs };
}

export async function executeSingleProfilePrewarm(
  input: RunProfilePrewarmInput,
  deps: PrewarmRunnerDeps = {}
): Promise<{
  state: PrewarmConfigState;
  runs: PrewarmRunEntry[];
  latestQuota: ProfileQuotaSnapshot;
}> {
  const profile = await findProfile(input.profileId);
  if (!profile || profile.status !== "active") {
    throw new Error(`未找到可用配置：${input.profileId}`);
  }

  if (profile.engine === "codex") {
    const catalog = await listCodexAvailableModels(profile.id);
    const { run, latestQuota } = await runCodexProfilePrewarm(
      profile,
      {
        id: "manual",
        name: "手动即时预热",
        model: input.model?.trim() || catalog.recommendedModel,
        reasoningEffort: input.reasoningEffort ?? "low",
        message: input.message?.trim() || DEFAULT_PREWARM_MESSAGE,
        skipIfActive: input.skipIfActive ?? true,
        compactSystemPrompt: Boolean(input.compactSystemPrompt)
      },
      deps
    );
    const state = await appendPrewarmRuns(null, [run]);
    return { state, runs: [run], latestQuota };
  }

  const { runs, latestQuota } = await runAntigravityProfilePrewarm(
    profile,
    {
      id: "manual",
      name: "手动即时预热",
      reasoningEffort: input.reasoningEffort ?? "low",
      message: input.message?.trim() || DEFAULT_PREWARM_MESSAGE,
      skipIfActive: input.skipIfActive ?? true,
      antigravityGroups: input.antigravityGroups?.length ? input.antigravityGroups : ["gemini"],
      antigravityModels: input.antigravityModels ?? {
        gemini: "gemini-helium-low",
        claude_gpt: "claude-sonnet-5.5"
      },
      autoCleanSession: input.autoCleanSession !== false
    },
    deps
  );
  const state = await appendPrewarmRuns(null, runs);
  return { state, runs, latestQuota };
}
