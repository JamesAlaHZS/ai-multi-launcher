import fs from "node:fs/promises";
import path from "node:path";
import type {
  EngineAutoPrewarmConfig,
  EngineType,
  PrewarmConfigState,
  PrewarmRunEntry,
  UpdateEngineAutoPrewarmInput
} from "../../src/shared/types.js";
import { ensureDir, readJsonFile, writeJsonFile } from "./fs-utils.js";
import { getAppPaths } from "./paths.js";

export const DEFAULT_PREWARM_MESSAGE =
  "只回复1，不要读取文件、调用工具或执行其他工作。";

function defaultEngineConfig(engine: EngineType): EngineAutoPrewarmConfig {
  return {
    engine,
    enabled: false,
    intervalMinutes: 15,
    activeHoursEnabled: false,
    activeStartTime: "07:00",
    activeEndTime: "23:00",
    wakeToRun: false,
    staggerSeconds: 15,
    cooldownMinutes: 30,
    model: engine === "codex" ? "gpt-6-luna" : "gemini-helium-low",
    reasoningEffort: "low",
    compactSystemPrompt: false,
    antigravityGroups: ["gemini"],
    antigravityModels: {
      gemini: "gemini-helium-low",
      claude_gpt: "claude-sonnet-5.5"
    },
    autoCleanSession: true,
    message: DEFAULT_PREWARM_MESSAGE,
    schedulerState: "unscheduled",
    lastSweepAt: null,
    updatedAt: new Date(0).toISOString()
  };
}

function createEmptyState(): PrewarmConfigState {
  return {
    schemaVersion: 2,
    codexPrewarmEnabled: false,
    antigravityPrewarmEnabled: false,
    autoPrewarm: {
      codex: defaultEngineConfig("codex"),
      antigravity: defaultEngineConfig("antigravity")
    },
    lastAttemptByProfile: {},
    policies: [],
    runs: []
  };
}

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

function normalizeEngineConfig(
  engine: EngineType,
  raw: Partial<EngineAutoPrewarmConfig> | undefined,
  legacyEnabled?: boolean
): EngineAutoPrewarmConfig {
  const base = defaultEngineConfig(engine);
  if (!raw || typeof raw !== "object") {
    return { ...base, enabled: Boolean(legacyEnabled) };
  }
  const interval =
    raw.intervalMinutes === 30 || raw.intervalMinutes === 60 ? raw.intervalMinutes : 15;
  return {
    ...base,
    ...raw,
    engine,
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : Boolean(legacyEnabled),
    intervalMinutes: interval,
    activeHoursEnabled: Boolean(raw.activeHoursEnabled),
    activeStartTime:
      typeof raw.activeStartTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.activeStartTime)
        ? raw.activeStartTime
        : base.activeStartTime,
    activeEndTime:
      typeof raw.activeEndTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.activeEndTime)
        ? raw.activeEndTime
        : base.activeEndTime,
    wakeToRun: Boolean(raw.wakeToRun),
    staggerSeconds:
      typeof raw.staggerSeconds === "number"
        ? Math.max(0, Math.min(300, Math.round(raw.staggerSeconds)))
        : base.staggerSeconds,
    cooldownMinutes:
      typeof raw.cooldownMinutes === "number"
        ? Math.max(5, Math.min(240, Math.round(raw.cooldownMinutes)))
        : base.cooldownMinutes,
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : base.model,
    reasoningEffort: raw.reasoningEffort === "medium" ? "medium" : "low",
    compactSystemPrompt: Boolean(raw.compactSystemPrompt),
    antigravityGroups:
      Array.isArray(raw.antigravityGroups) && raw.antigravityGroups.length > 0
        ? Array.from(new Set(raw.antigravityGroups))
        : base.antigravityGroups,
    antigravityModels: {
      gemini: raw.antigravityModels?.gemini?.trim() || base.antigravityModels.gemini,
      claude_gpt: raw.antigravityModels?.claude_gpt?.trim() || base.antigravityModels.claude_gpt
    },
    autoCleanSession: raw.autoCleanSession !== false,
    message:
      typeof raw.message === "string" && raw.message.trim()
        ? raw.message.trim().slice(0, 240)
        : base.message,
    schedulerState:
      raw.schedulerState === "scheduled" ||
      raw.schedulerState === "in_app_only" ||
      raw.schedulerState === "error"
        ? raw.schedulerState
        : "unscheduled"
  };
}

function normalizeState(
  raw: (Partial<Omit<PrewarmConfigState, "schemaVersion">> & { schemaVersion?: number }) | null | undefined
): PrewarmConfigState {
  if (!raw || typeof raw !== "object") {
    return createEmptyState();
  }
  const codex = normalizeEngineConfig("codex", raw.autoPrewarm?.codex, raw.codexPrewarmEnabled);
  const antigravity = normalizeEngineConfig(
    "antigravity",
    raw.autoPrewarm?.antigravity,
    raw.antigravityPrewarmEnabled
  );
  return {
    schemaVersion: 2,
    codexPrewarmEnabled: codex.enabled,
    antigravityPrewarmEnabled: antigravity.enabled,
    autoPrewarm: { codex, antigravity },
    lastAttemptByProfile:
      raw.lastAttemptByProfile && typeof raw.lastAttemptByProfile === "object"
        ? { ...raw.lastAttemptByProfile }
        : {},
    policies: Array.isArray(raw.policies) ? raw.policies : [],
    runs: Array.isArray(raw.runs) ? raw.runs.slice(0, 100) : []
  };
}

export async function loadPrewarmState(): Promise<PrewarmConfigState> {
  const raw = await readJsonFile<Record<string, unknown>>(getPrewarmStoreFile(), {});
  return normalizeState(raw as Partial<PrewarmConfigState>);
}

async function savePrewarmState(state: PrewarmConfigState): Promise<void> {
  await writeJsonFile(getPrewarmStoreFile(), {
    ...state,
    schemaVersion: 2,
    codexPrewarmEnabled: state.autoPrewarm.codex.enabled,
    antigravityPrewarmEnabled: state.autoPrewarm.antigravity.enabled,
    runs: state.runs.slice(0, 100)
  });
}

export async function updateEngineAutoPrewarmRecord(
  input: UpdateEngineAutoPrewarmInput
): Promise<{ state: PrewarmConfigState; config: EngineAutoPrewarmConfig }> {
  return serializeMutation(async () => {
    const state = await loadPrewarmState();
    const prev = state.autoPrewarm[input.engine];
    const merged = normalizeEngineConfig(input.engine, {
      ...prev,
      ...input,
      antigravityModels: input.antigravityModels
        ? {
            gemini: input.antigravityModels.gemini ?? prev.antigravityModels.gemini,
            claude_gpt: input.antigravityModels.claude_gpt ?? prev.antigravityModels.claude_gpt
          }
        : prev.antigravityModels,
      updatedAt: new Date().toISOString()
    });
    state.autoPrewarm[input.engine] = merged;
    state.codexPrewarmEnabled = state.autoPrewarm.codex.enabled;
    state.antigravityPrewarmEnabled = state.autoPrewarm.antigravity.enabled;
    await savePrewarmState(state);
    return { state, config: merged };
  });
}

export async function updateAutoPrewarmSchedulerMetadata(
  engine: EngineType,
  patch: Pick<EngineAutoPrewarmConfig, "taskName" | "schedulerState" | "schedulerMessage">
): Promise<PrewarmConfigState> {
  return serializeMutation(async () => {
    const state = await loadPrewarmState();
    state.autoPrewarm[engine] = {
      ...state.autoPrewarm[engine],
      ...patch,
      updatedAt: new Date().toISOString()
    };
    await savePrewarmState(state);
    return state;
  });
}

export async function recordAutoPrewarmSweep(
  engine: EngineType,
  newRuns: PrewarmRunEntry[],
  summary: string,
  attemptedProfileIds: string[]
): Promise<PrewarmConfigState> {
  return serializeMutation(async () => {
    const state = await loadPrewarmState();
    const nowIso = new Date().toISOString();
    state.runs = [...newRuns, ...state.runs].slice(0, 100);
    for (const pid of attemptedProfileIds) {
      state.lastAttemptByProfile[pid] = nowIso;
    }
    state.autoPrewarm[engine] = {
      ...state.autoPrewarm[engine],
      lastSweepAt: nowIso,
      lastSweepSummary: summary,
      updatedAt: nowIso
    };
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
