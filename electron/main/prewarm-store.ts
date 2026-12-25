import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  PrewarmConfigState,
  PrewarmPolicy,
  PrewarmRunEntry,
  UpsertPrewarmPolicyInput
} from "../../src/shared/types.js";
import { ensureDir, readJsonFile, writeJsonFile } from "./fs-utils.js";
import { getAppPaths } from "./paths.js";

export const DEFAULT_PREWARM_MESSAGE =
  "只回复1，不要读取文件、调用工具或执行其他工作。";

const EMPTY_STATE: PrewarmConfigState = {
  schemaVersion: 1,
  codexPrewarmEnabled: false,
  antigravityPrewarmEnabled: false,
  policies: [],
  runs: []
};

let mutationChain: Promise<void> = Promise.resolve();

function serializeMutation<T>(fn: () => Promise<T>): Promise<T> {
  const result = mutationChain.then(fn, fn);
  mutationChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

export function getPrewarmStoreFile(): string {
  return path.join(getAppPaths().appDataDir, "quota-prewarm.json");
}

export function getPrewarmLogDir(): string {
  return path.join(getAppPaths().appDataDir, "logs", "prewarm");
}

export function getPrewarmScratchCwd(): string {
  return path.join(getAppPaths().appDataDir, "prewarm-cwd");
}

export function getCompactInstructionsFile(): string {
  return path.join(getAppPaths().appDataDir, "prewarm-compact-instructions.md");
}

function normalizeState(raw: Partial<PrewarmConfigState> | null | undefined): PrewarmConfigState {
  if (!raw || typeof raw !== "object") {
    return structuredClone(EMPTY_STATE);
  }
  return {
    schemaVersion: 1,
    codexPrewarmEnabled: Boolean(raw.codexPrewarmEnabled),
    antigravityPrewarmEnabled: Boolean(raw.antigravityPrewarmEnabled),
    policies: Array.isArray(raw.policies) ? raw.policies : [],
    runs: Array.isArray(raw.runs) ? raw.runs.slice(0, 120) : []
  };
}

export async function loadPrewarmState(): Promise<PrewarmConfigState> {
  const raw = await readJsonFile<Partial<PrewarmConfigState>>(getPrewarmStoreFile(), EMPTY_STATE);
  return normalizeState(raw);
}

async function savePrewarmState(state: PrewarmConfigState): Promise<void> {
  await writeJsonFile(getPrewarmStoreFile(), {
    ...state,
    schemaVersion: 1,
    runs: state.runs.slice(0, 120)
  });
}

export async function updatePrewarmMasterToggles(patch: {
  codexPrewarmEnabled?: boolean;
  antigravityPrewarmEnabled?: boolean;
}): Promise<PrewarmConfigState> {
  return serializeMutation(async () => {
    const state = await loadPrewarmState();
    if (patch.codexPrewarmEnabled !== undefined) {
      state.codexPrewarmEnabled = Boolean(patch.codexPrewarmEnabled);
    }
    if (patch.antigravityPrewarmEnabled !== undefined) {
      state.antigravityPrewarmEnabled = Boolean(patch.antigravityPrewarmEnabled);
    }
    await savePrewarmState(state);
    return state;
  });
}

export async function upsertPrewarmPolicyRecord(
  input: UpsertPrewarmPolicyInput
): Promise<{ state: PrewarmConfigState; policy: PrewarmPolicy }> {
  return serializeMutation(async () => {
    const state = await loadPrewarmState();
    const now = new Date().toISOString();
    const existingIdx = input.id
      ? state.policies.findIndex((p) => p.id === input.id)
      : -1;
    const existing = existingIdx >= 0 ? state.policies[existingIdx] : null;

    const cleanProfileIds = Array.from(
      new Set(input.profileIds.map((id) => id.trim()).filter(Boolean))
    );
    const staggerSeconds = Math.max(0, Math.min(300, Math.round(input.staggerSeconds ?? 20)));
    const message = (input.message?.trim() || DEFAULT_PREWARM_MESSAGE).slice(0, 240);

    const policy: PrewarmPolicy = {
      id: existing?.id ?? randomUUID(),
      name: input.name.trim() || (input.engine === "codex" ? "Codex 5h 窗口预热" : "Antigravity 5h 窗口预热"),
      engine: input.engine,
      enabled: Boolean(input.enabled),
      profileIds: cleanProfileIds,
      scheduleMode: input.scheduleMode === "once" ? "once" : "weekly",
      weekdays: Array.from(new Set(input.weekdays)),
      oneTimeDate: input.scheduleMode === "once" ? input.oneTimeDate?.trim() || undefined : undefined,
      localTime: input.localTime.trim(),
      wakeToRun: Boolean(input.wakeToRun),
      skipIfActive: input.skipIfActive !== false,
      staggerSeconds,
      model: input.model.trim() || (input.engine === "codex" ? "gpt-6-luna" : "gemini-helium-low"),
      reasoningEffort: input.reasoningEffort === "medium" ? "medium" : "low",
      antigravityGroups:
        input.engine === "antigravity"
          ? input.antigravityGroups?.length
            ? Array.from(new Set(input.antigravityGroups))
            : ["gemini"]
          : undefined,
      antigravityModels:
        input.engine === "antigravity"
          ? {
              gemini: input.antigravityModels?.gemini?.trim() || "gemini-helium-low",
              claude_gpt: input.antigravityModels?.claude_gpt?.trim() || "claude-sonnet-5.5"
            }
          : undefined,
      message,
      compactSystemPrompt: Boolean(input.compactSystemPrompt),
      autoCleanSession: input.autoCleanSession !== false,
      taskName: existing?.taskName,
      schedulerState: existing?.schedulerState ?? "unscheduled",
      schedulerMessage: existing?.schedulerMessage,
      lastRunAt: existing?.lastRunAt ?? null,
      lastRunSummary: existing?.lastRunSummary,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };

    if (existingIdx >= 0) {
      state.policies[existingIdx] = policy;
    } else {
      state.policies.unshift(policy);
    }

    await savePrewarmState(state);
    return { state, policy };
  });
}

export async function updatePolicySchedulerMetadata(
  policyId: string,
  patch: Pick<PrewarmPolicy, "taskName" | "schedulerState" | "schedulerMessage"> & {
    enabled?: boolean;
  }
): Promise<PrewarmConfigState> {
  return serializeMutation(async () => {
    const state = await loadPrewarmState();
    const idx = state.policies.findIndex((p) => p.id === policyId);
    if (idx < 0) return state;
    state.policies[idx] = {
      ...state.policies[idx],
      ...patch,
      updatedAt: new Date().toISOString()
    };
    await savePrewarmState(state);
    return state;
  });
}

export async function deletePrewarmPolicyRecord(
  policyId: string
): Promise<{ state: PrewarmConfigState; removed: PrewarmPolicy | null }> {
  return serializeMutation(async () => {
    const state = await loadPrewarmState();
    const removed = state.policies.find((p) => p.id === policyId) ?? null;
    state.policies = state.policies.filter((p) => p.id !== policyId);
    await savePrewarmState(state);
    return { state, removed };
  });
}

export async function appendPrewarmRuns(
  policyId: string | null,
  newRuns: PrewarmRunEntry[],
  summary?: string
): Promise<PrewarmConfigState> {
  return serializeMutation(async () => {
    const state = await loadPrewarmState();
    state.runs = [...newRuns, ...state.runs].slice(0, 120);
    if (policyId) {
      const idx = state.policies.findIndex((p) => p.id === policyId);
      if (idx >= 0) {
        state.policies[idx] = {
          ...state.policies[idx],
          lastRunAt: new Date().toISOString(),
          lastRunSummary: summary ?? state.policies[idx].lastRunSummary,
          updatedAt: new Date().toISOString()
        };
      }
    }
    await savePrewarmState(state);
    return state;
  });
}

export async function writePrewarmRunLog(fileKey: string, content: string): Promise<string> {
  const logDir = getPrewarmLogDir();
  await ensureDir(logDir);
  const safeKey = fileKey.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const logFile = path.join(logDir, `${safeKey}.log`);
  const line = `[${new Date().toISOString()}]\n${content.slice(0, 16_000)}\n---\n`;
  await fs.appendFile(logFile, line, "utf8").catch(() => undefined);
  return logFile;
}
