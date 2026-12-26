export type EngineType = "antigravity" | "codex";

export type AntigravityVariant = "antigravity_app" | "antigravity_ide";

export type AntigravityAuthMode = "google_account" | "gemini_api_key" | "custom_gateway";
export type CodexAuthMode = "chatgpt_account" | "official_openai" | "third_party_responses";
export type ProfileAuthMode = AntigravityAuthMode | CodexAuthMode;

export const CODEX_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type ReasoningEffort = typeof CODEX_EFFORTS[number];
export type LanguageCode = "zh-CN" | "en";

export interface ProfilePaths {
  appPath: string;
  profileHome: string;
  userDataDir: string;
  extensionsDir?: string;
  launcherPath: string;
}

export interface ProfileProviderConfig {
  displayName: string;
  baseUrl?: string;
  model: string;
  envKeyName: string;
  wireProtocol?: string;
  proxyUrl?: string;
  reasoningEffort?: ReasoningEffort;
  wslDistro?: string;
  googleCloudProject?: string;
}

export interface ProfileRecord {
  id: string;
  name: string;
  engine: EngineType;
  antigravityVariant?: AntigravityVariant;
  status: "active" | "deleted";
  credentialScope?: string;
  /** Antigravity only: bind directly to native default ~/.gemini & %APPDATA%\Antigravity so direct launch and Multi Launcher share live history & login. */
  useDefaultHome?: boolean;
  /** Optional conversation auto-sync source before launching an isolated profile: "default" or another profileId. */
  autoSyncConversationsFrom?: string;
  paths: ProfilePaths;
  auth: {
    mode: ProfileAuthMode;
  };
  provider: ProfileProviderConfig;
  appearance: {
    iconBackgroundColor: string;
    notes?: string;
  };
  launch: {
    lastLaunchedAt: string | null;
    lastKnownPid: number | null;
    lastKnownUserDataDir: string;
  };
  timestamps: {
    createdAt: string;
    updatedAt: string;
  };
}

export interface HistorySyncSource {
  type: "default" | "profile";
  profileId?: string;
}

export interface CreateProfileInput {
  name: string;
  engine: EngineType;
  antigravityVariant?: AntigravityVariant;
  useDefaultHome?: boolean;
  autoSyncConversationsFrom?: string;
  authMode: ProfileAuthMode;
  appPath?: string;
  launcherDirectory?: string;
  inheritDefaultConfig: boolean;
  linkDeveloperDotfiles?: boolean;
  syncHistory?: {
    enabled: boolean;
    scope?: "projects" | "all";
    sources?: HistorySyncSource[];
  };
  provider: {
    displayName: string;
    baseUrl?: string;
    model: string;
    apiKey?: string;
    wireProtocol?: string;
    proxyUrl?: string;
    reasoningEffort?: ReasoningEffort;
    wslDistro?: string;
    googleCloudProject?: string;
  };
  appearance?: {
    iconBackgroundColor?: string;
    notes?: string;
  };
}

export interface UpdateProfileInput {
  profileId: string;
  name?: string;
  appPath?: string;
  antigravityVariant?: AntigravityVariant;
  useDefaultHome?: boolean;
  autoSyncConversationsFrom?: string;
  authMode?: ProfileAuthMode;
  provider: {
    displayName: string;
    baseUrl?: string;
    model: string;
    apiKey?: string;
    wireProtocol?: string;
    proxyUrl?: string;
    reasoningEffort?: ReasoningEffort;
    wslDistro?: string;
    googleCloudProject?: string;
  };
  appearance?: {
    iconBackgroundColor?: string;
    notes?: string;
  };
}

export type AccountMatchStatus =
  | "same"
  | "mismatch"
  | "target_unassigned"
  | "source_unassigned"
  | "unknown";

export interface AccountIdentitySummary {
  engine: EngineType;
  authKind: "google" | "chatgpt" | "api_key" | "unknown";
  accountId: string | null;
  email: string | null;
  displayName: string | null;
  label: string | null;
}

export interface SyncSourceCandidate {
  id: string;
  sourceType: "default" | "profile";
  sourceProfileId?: string;
  engine: EngineType;
  antigravityVariant?: AntigravityVariant;
  name: string;
  dataDir: string;
  conversationCount: number;
  account: AccountIdentitySummary;
  accountMatch: AccountMatchStatus;
  syncAllowedByDefault: boolean;
  reason?: string;
}

export interface ProfileSyncInspection {
  profileId: string;
  engine: EngineType;
  targetAccount: AccountIdentitySummary;
  targetConversationCount: number;
  sources: SyncSourceCandidate[];
}

export interface SyncResourcesInput {
  profileId: string;
  syncConfigAndSkills: boolean;
  syncConversations: boolean;
  sourceType: "default" | "profile";
  sourceProfileId?: string;
  syncMode?: "merge" | "replace";
  allowCrossAccount?: boolean;
}

export interface SyncResourcesResult {
  copiedItems: string[];
  syncedConversations?: number;
  skippedForeignConversations?: number;
  sourceAccount?: AccountIdentitySummary;
  targetAccount?: AccountIdentitySummary;
}

export interface ProfileConversationStats {
  profileId: string;
  conversationCount: number;
  defaultConversationCount: number;
  effectiveDataDir: string;
  defaultDataDir: string;
}

export interface RuntimeStatusItem {
  profileId: string;
  status: "running" | "not_running" | "unknown";
  pid: number | null;
  processCount: number;
  detail: string;
}

export interface EnvironmentCheckItem {
  id: string;
  engine: "antigravity" | "codex" | "system";
  label: string;
  importance: "required" | "optional";
  status: "pass" | "warn" | "fail";
  path?: string;
  detail: string;
}

export interface EnvironmentReport {
  platform: string;
  antigravityAppPath: string;
  antigravityAppExists: boolean;
  antigravityIdePath: string | null;
  antigravityIdeExists: boolean;
  antigravityLsStamp: string | null;
  codexAppPath: string;
  codexAppExists: boolean;
  codexCliPath: string | null;
  codexCliVersion: string | null;
  agyCliPath: string | null;
  agyCliVersion: string | null;
  nodePath: string | null;
  nodeVersion: string | null;
  wslDistros: string[];
  checks: EnvironmentCheckItem[];
}

export interface ConfigBackupItem {
  fileName: string;
  backupPath: string;
  createdAt: string;
  sizeBytes: number;
}

export interface ProviderTestInput {
  engine: EngineType;
  authMode: ProfileAuthMode;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  proxyUrl?: string;
}

export interface ProviderTestResult {
  deviceLoginCommand?: string;
  ok: boolean;
  status: "ok" | "auth_failed" | "network_error" | "skipped" | "unknown_error";
  summary: string;
  details: string;
  latencyMs?: number;
}

export interface ProviderModelsResult {
  ok: boolean;
  summary: string;
  details: string;
  models: string[];
}

export interface LegacyCodexProfileCandidate {
  id: string;
  name: string;
  legacyStatus: "active" | "deleted";
  authMode: CodexAuthMode;
  model: string;
  providerName: string;
  codexHome: string;
  userDataDir: string;
  alreadyImported: boolean;
}

export interface AntigravityHansStatus {
  installed: boolean;
  version: string | null;
  updatedAt: string | null;
  cachePath: string;
  activeSessions: number;
}

export interface QuotaWindowSnapshot {
  label: string;
  groupId: string;
  groupName: string;
  kind: "five_hour" | "weekly" | "other";
  windowMinutes: number | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  active: boolean;
  exhausted: boolean;
  confidence: "live" | "exact" | "estimated";
}

export interface ProfileQuotaSnapshot {
  profileId: string;
  profileName: string;
  engine: EngineType;
  authMode: ProfileAuthMode;
  accountEmail: string | null;
  accountLabel: string | null;
  available: boolean;
  source: "codex_app_server" | "codex_rollout" | "agy_cli" | "unsupported" | "unavailable";
  planType: string | null;
  ordinaryUsageAllowed: boolean | null;
  resetCreditsAvailable: number;
  supportsFiveHourPrewarm: boolean;
  hasActiveFiveHourWindow: boolean;
  observedAt: string | null;
  fetchedAt: string;
  windows: QuotaWindowSnapshot[];
  reason?: string;
}

export interface CodexCatalogModelItem {
  slug: string;
  displayName: string;
  description: string;
  isLegacy: boolean;
  efforts: string[];
}

export interface CodexModelsCatalogResult {
  models: CodexCatalogModelItem[];
  recommendedModel: string;
  sourcePath: string | null;
}

export type PrewarmScheduleMode = "weekly" | "once";
export type PrewarmWeekday = "MON" | "TUE" | "WED" | "THU" | "FRI" | "SAT" | "SUN";
export type AntigravityQuotaGroup = "gemini" | "claude_gpt";
export type PrewarmRunOutcome =
  | "sent"
  | "skipped_active"
  | "skipped_unsupported"
  | "skipped_weekly_exhausted"
  | "skipped_cooldown"
  | "skipped_disabled"
  | "failed";

export interface PrewarmRunEntry {
  id: string;
  policyId: string;
  policyName: string;
  profileId: string;
  profileName: string;
  engine: EngineType;
  groupId: string;
  model: string;
  startedAt: string;
  finishedAt: string;
  outcome: PrewarmRunOutcome;
  usedCompactInstructions?: boolean;
  fallbackToDefaultInstructions?: boolean;
  cleanedConversationId?: string | null;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  beforeUsedPercent?: number | null;
  afterUsedPercent?: number | null;
  afterResetsAt?: string | null;
  message: string;
}

export interface PrewarmPolicy {
  id: string;
  name: string;
  engine: EngineType;
  enabled: boolean;
  profileIds: string[];
  scheduleMode: PrewarmScheduleMode;
  weekdays: PrewarmWeekday[];
  oneTimeDate?: string;
  localTime: string;
  wakeToRun: boolean;
  skipIfActive: boolean;
  staggerSeconds: number;
  model: string;
  reasoningEffort: "low" | "medium";
  antigravityGroups?: AntigravityQuotaGroup[];
  antigravityModels?: {
    gemini?: string;
    claude_gpt?: string;
  };
  message: string;
  compactSystemPrompt: boolean;
  autoCleanSession: boolean;
  taskName?: string;
  schedulerState: "unscheduled" | "scheduled" | "in_app_only" | "error";
  schedulerMessage?: string;
  lastRunAt?: string | null;
  lastRunSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertPrewarmPolicyInput {
  id?: string;
  name: string;
  engine: EngineType;
  enabled: boolean;
  profileIds: string[];
  scheduleMode: PrewarmScheduleMode;
  weekdays: PrewarmWeekday[];
  oneTimeDate?: string;
  localTime: string;
  wakeToRun: boolean;
  skipIfActive: boolean;
  staggerSeconds: number;
  model: string;
  reasoningEffort: "low" | "medium";
  antigravityGroups?: AntigravityQuotaGroup[];
  antigravityModels?: {
    gemini?: string;
    claude_gpt?: string;
  };
  message: string;
  compactSystemPrompt: boolean;
  autoCleanSession: boolean;
}

export interface EngineAutoPrewarmConfig {
  engine: EngineType;
  enabled: boolean;
  intervalMinutes: 15 | 30 | 60;
  activeHoursEnabled: boolean;
  activeStartTime: string;
  activeEndTime: string;
  wakeToRun: boolean;
  staggerSeconds: number;
  cooldownMinutes: number;
  model: string;
  reasoningEffort: "low" | "medium";
  compactSystemPrompt: boolean;
  antigravityGroups: AntigravityQuotaGroup[];
  antigravityModels: {
    gemini: string;
    claude_gpt: string;
  };
  autoCleanSession: boolean;
  message: string;
  taskName?: string;
  schedulerState: "unscheduled" | "scheduled" | "in_app_only" | "error";
  schedulerMessage?: string;
  lastSweepAt?: string | null;
  lastSweepSummary?: string;
  updatedAt: string;
}

export interface UpdateEngineAutoPrewarmInput {
  engine: EngineType;
  enabled?: boolean;
  intervalMinutes?: 15 | 30 | 60;
  activeHoursEnabled?: boolean;
  activeStartTime?: string;
  activeEndTime?: string;
  wakeToRun?: boolean;
  staggerSeconds?: number;
  cooldownMinutes?: number;
  model?: string;
  reasoningEffort?: "low" | "medium";
  compactSystemPrompt?: boolean;
  antigravityGroups?: AntigravityQuotaGroup[];
  antigravityModels?: {
    gemini?: string;
    claude_gpt?: string;
  };
  autoCleanSession?: boolean;
  message?: string;
}

export interface PrewarmConfigState {
  schemaVersion: 2;
  codexPrewarmEnabled: boolean;
  antigravityPrewarmEnabled: boolean;
  autoPrewarm: {
    codex: EngineAutoPrewarmConfig;
    antigravity: EngineAutoPrewarmConfig;
  };
  lastAttemptByProfile: Record<string, string>;
  policies: PrewarmPolicy[];
  runs: PrewarmRunEntry[];
}

export interface RunProfilePrewarmInput {
  profileId: string;
  model?: string;
  reasoningEffort?: "low" | "medium";
  message?: string;
  compactSystemPrompt?: boolean;
  skipIfActive?: boolean;
  antigravityGroups?: AntigravityQuotaGroup[];
  antigravityModels?: {
    gemini?: string;
    claude_gpt?: string;
  };
  autoCleanSession?: boolean;
}

export interface AppSettings {
  language: LanguageCode;
  theme: "light" | "dark";
  antigravityStorageRoot?: string;
  codexStorageRoot?: string;
  defaultAntigravityAppPath?: string;
  defaultAntigravityIdePath?: string;
  defaultCodexAppPath?: string;
  defaultLauncherRoot?: string;
  antigravityChineseUi?: boolean;
  antigravityChineseAiRules?: boolean;
  autoRefreshRuntimeSeconds: number;
}

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  arch: string;
  electronVersion: string;
  appDataDir: string;
  defaultLauncherRoot: string;
  antigravityProfileRoot: string;
  codexProfileRoot: string;
}

export interface MultiLauncherApi {
  getAppInfo: () => Promise<AppInfo>;
  getSettings: () => Promise<AppSettings>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  openExternalUrl: (url: string) => Promise<void>;
  revealPath: (targetPath: string) => Promise<void>;
  pickExecutablePath: (engine: EngineType) => Promise<string | null>;
  pickDirectory: (defaultPath?: string) => Promise<string | null>;
  getEnvironmentReport: () => Promise<EnvironmentReport>;
  getDiagnosticsReport: () => Promise<string>;
  listProfiles: (includeDeleted?: boolean) => Promise<ProfileRecord[]>;
  getRuntimeStatus: () => Promise<RuntimeStatusItem[]>;
  createProfile: (input: CreateProfileInput) => Promise<{
    profile: ProfileRecord;
    launcherPath: string;
  }>;
  updateProfile: (input: UpdateProfileInput) => Promise<{
    profile: ProfileRecord;
    launcherPath: string;
  }>;
  deleteProfile: (profileId: string) => Promise<{ ok: boolean }>;
  restoreProfile: (profileId: string) => Promise<{ ok: boolean }>;
  permanentlyDeleteProfile: (profileId: string) => Promise<{ ok: boolean }>;
  openProfile: (profileId: string) => Promise<{ pid: number | null; focusedExisting?: boolean; codexRestartRequired?: boolean }>;
  stopProfile: (profileId: string) => Promise<{ stoppedPids: number[] }>;
  generateLauncher: (profileId: string) => Promise<{ launcherPath: string }>;
  migrateProfileStorage: (
    profileId: string,
    targetRoot?: string
  ) => Promise<{ profile: ProfileRecord; targetDir: string }>;
  syncProfileResources: (input: SyncResourcesInput) => Promise<SyncResourcesResult>;
  getProfileSyncInspection: (profileId: string) => Promise<ProfileSyncInspection>;
  listEngineSyncSources: (engine: EngineType) => Promise<SyncSourceCandidate[]>;
  getProfileStats: (profileId: string) => Promise<ProfileConversationStats>;
  listConfigBackups: (profileId: string) => Promise<ConfigBackupItem[]>;
  restoreConfigBackup: (input: { profileId: string; backupPath: string }) => Promise<{ ok: boolean }>;
  readProfileLaunchLog: (profileId: string) => Promise<string>;
  testProvider: (input: ProviderTestInput) => Promise<ProviderTestResult>;
  testProfileProvider: (input: {
    profileId: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  }) => Promise<ProviderTestResult>;
  listProviderModels: (input: ProviderTestInput) => Promise<ProviderModelsResult>;
  listProfileProviderModels: (input: {
    profileId: string;
    baseUrl?: string;
    apiKey?: string;
  }) => Promise<ProviderModelsResult>;
  detectLegacyCodexProfiles: () => Promise<LegacyCodexProfileCandidate[]>;
  importLegacyCodexProfiles: (profileIds?: string[]) => Promise<{ importedCount: number }>;
  getAntigravityHansStatus: () => Promise<AntigravityHansStatus>;
  updateAntigravityHansOverlay: () => Promise<AntigravityHansStatus>;
  getAllQuotas: (options?: { engine?: EngineType; profileIds?: string[] }) => Promise<ProfileQuotaSnapshot[]>;
  getProfileQuota: (profileId: string) => Promise<ProfileQuotaSnapshot>;
  listCodexAvailableModels: (profileId?: string) => Promise<CodexModelsCatalogResult>;
  getPrewarmState: () => Promise<PrewarmConfigState>;
  updateAutoPrewarmConfig: (
    input: UpdateEngineAutoPrewarmInput
  ) => Promise<PrewarmConfigState>;
  runAutoPrewarmSweepNow: (engine?: EngineType) => Promise<{
    state: PrewarmConfigState;
    runs: PrewarmRunEntry[];
    quotas: ProfileQuotaSnapshot[];
  }>;
  syncPrewarmSchedules: () => Promise<PrewarmConfigState>;
}

declare global {
  interface Window {
    multiLauncher: MultiLauncherApi;
  }
}
