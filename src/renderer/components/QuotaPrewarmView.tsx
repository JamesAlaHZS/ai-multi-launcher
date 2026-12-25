import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CalendarClock,
  Clock,
  ExternalLink,
  Flame,
  Play,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import type {
  AntigravityQuotaGroup,
  CodexModelsCatalogResult,
  EngineType,
  EnvironmentReport,
  LanguageCode,
  PrewarmConfigState,
  PrewarmPolicy,
  PrewarmScheduleMode,
  PrewarmWeekday,
  ProfileQuotaSnapshot,
  ProfileRecord,
  QuotaWindowSnapshot
} from "@shared/types";
import { t } from "../i18n";

interface QuotaPrewarmViewProps {
  lang: LanguageCode;
  profiles: ProfileRecord[];
  envReport: EnvironmentReport | null;
  onSelectProfile: (profileId: string) => void;
  onNotify: (msg: string) => void;
}

const WEEKDAY_ITEMS: Array<{ code: PrewarmWeekday; zh: string; en: string }> = [
  { code: "MON", zh: "一", en: "Mon" },
  { code: "TUE", zh: "二", en: "Tue" },
  { code: "WED", zh: "三", en: "Wed" },
  { code: "THU", zh: "四", en: "Thu" },
  { code: "FRI", zh: "五", en: "Fri" },
  { code: "SAT", zh: "六", en: "Sat" },
  { code: "SUN", zh: "日", en: "Sun" }
];

const DEFAULT_PREWARM_MESSAGE = "只回复1，不要读取文件、调用工具或执行其他工作。";

function tomorrowLocalDate(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatResetCountdown(iso: string | null, lang: LanguageCode, inactiveFiveHour: boolean): string {
  if (inactiveFiveHour) {
    return t(lang, "窗口未激活（发首条消息开始 5h 计时）", "Idle (starts 5h timer on first request)");
  }
  if (!iso) return t(lang, "无重置时间", "No reset time");
  const targetMs = Date.parse(iso);
  if (Number.isNaN(targetMs)) return "-";
  const diffMin = Math.max(0, Math.round((targetMs - Date.now()) / 60_000));
  const timeText = new Intl.DateTimeFormat(lang === "zh-CN" ? "zh-CN" : "en-US", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date(targetMs));
  if (diffMin < 60) {
    return lang === "zh-CN" ? `${diffMin} 分钟后重置 (${timeText})` : `Resets in ${diffMin}m (${timeText})`;
  }
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return lang === "zh-CN"
    ? `${h} 小时 ${m} 分钟后重置 (${timeText})`
    : `Resets in ${h}h ${m}m (${timeText})`;
}

function formatShortTime(iso: string | null | undefined, lang: LanguageCode): string {
  if (!iso) return "-";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "-";
  return new Intl.DateTimeFormat(lang === "zh-CN" ? "zh-CN" : "en-US", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date(ms));
}

function resolveRemainingPercent(w: QuotaWindowSnapshot): number | null {
  if (w.remainingPercent !== null && Number.isFinite(w.remainingPercent)) {
    return Math.max(0, Math.min(100, Math.round(w.remainingPercent * 10) / 10));
  }
  if (w.usedPercent !== null && Number.isFinite(w.usedPercent)) {
    return Math.max(0, Math.min(100, Math.round((100 - w.usedPercent) * 10) / 10));
  }
  return null;
}

/**
 * Remaining quota color tone: higher remaining = green, moderate = amber, low/empty = red.
 */
function remainingTone(remainingPercent: number | null): "good" | "warn" | "danger" {
  if (remainingPercent === null || remainingPercent >= 35) return "good";
  if (remainingPercent >= 15) return "warn";
  return "danger";
}

function sourceLabel(source: ProfileQuotaSnapshot["source"], lang: LanguageCode): string {
  switch (source) {
    case "codex_app_server":
      return t(lang, "实时 RPC (0 消耗)", "Live RPC (0 cost)");
    case "codex_rollout":
      return t(lang, "本地会话缓存", "Local Rollout Cache");
    case "agy_cli":
      return t(lang, "agy CLI (0 消耗)", "agy CLI (0 cost)");
    case "unsupported":
      return t(lang, "无订阅配额", "No Plan Quota");
    default:
      return t(lang, "暂不可用", "Unavailable");
  }
}

export const QuotaPrewarmView: React.FC<QuotaPrewarmViewProps> = ({
  lang,
  profiles,
  envReport,
  onSelectProfile,
  onNotify
}) => {
  const [quotas, setQuotas] = useState<ProfileQuotaSnapshot[]>([]);
  const [loadingQuotas, setLoadingQuotas] = useState(false);
  const [refreshingProfileId, setRefreshingProfileId] = useState<string | null>(null);
  const [runningProfileId, setRunningProfileId] = useState<string | null>(null);
  const [runningPolicyId, setRunningPolicyId] = useState<string | null>(null);

  const [engineTab, setEngineTab] = useState<"all" | EngineType>("all");
  const [codexCatalog, setCodexCatalog] = useState<CodexModelsCatalogResult | null>(null);
  const [prewarmState, setPrewarmState] = useState<PrewarmConfigState>({
    schemaVersion: 1,
    codexPrewarmEnabled: false,
    antigravityPrewarmEnabled: false,
    policies: [],
    runs: []
  });

  // Policy Editor Modal state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [formName, setFormName] = useState("");
  const [formEngine, setFormEngine] = useState<EngineType>("codex");
  const [formEnabled, setFormEnabled] = useState(true);
  const [formProfileIds, setFormProfileIds] = useState<string[]>([]);
  const [formScheduleMode, setFormScheduleMode] = useState<PrewarmScheduleMode>("weekly");
  const [formWeekdays, setFormWeekdays] = useState<PrewarmWeekday[]>([
    "MON",
    "TUE",
    "WED",
    "THU",
    "FRI"
  ]);
  const [formOneTimeDate, setFormOneTimeDate] = useState(tomorrowLocalDate());
  const [formLocalTime, setFormLocalTime] = useState("07:00");
  const [formWakeToRun, setFormWakeToRun] = useState(true);
  const [formSkipIfActive, setFormSkipIfActive] = useState(true);
  const [formStaggerSeconds, setFormStaggerSeconds] = useState(20);
  const [formModel, setFormModel] = useState("gpt-6-luna");
  const [formEffort, setFormEffort] = useState<"low" | "medium">("low");
  const [formAgyGroups, setFormAgyGroups] = useState<AntigravityQuotaGroup[]>(["gemini"]);
  const [formAgyGeminiModel, setFormAgyGeminiModel] = useState("gemini-helium-low");
  const [formAgyClaudeModel, setFormAgyClaudeModel] = useState("claude-sonnet-5.5");
  const [formMessage, setFormMessage] = useState(DEFAULT_PREWARM_MESSAGE);
  const [formCompactPrompt, setFormCompactPrompt] = useState(false);
  const [formAutoClean, setFormAutoClean] = useState(true);
  const [savingPolicy, setSavingPolicy] = useState(false);

  const activeProfiles = useMemo(
    () => profiles.filter((p) => p.status === "active"),
    [profiles]
  );

  const scopedProfiles = useMemo(
    () =>
      engineTab === "all"
        ? activeProfiles
        : activeProfiles.filter((p) => p.engine === engineTab),
    [activeProfiles, engineTab]
  );

  const profileMap = useMemo(() => {
    const map = new Map<string, ProfileRecord>();
    for (const p of activeProfiles) map.set(p.id, p);
    return map;
  }, [activeProfiles]);

  const quotaMap = useMemo(() => {
    const map = new Map<string, ProfileQuotaSnapshot>();
    for (const q of quotas) map.set(q.profileId, q);
    return map;
  }, [quotas]);

  const loadAllData = useCallback(async () => {
    setLoadingQuotas(true);
    try {
      const [allQuotas, state, catalog] = await Promise.all([
        window.multiLauncher.getAllQuotas(),
        window.multiLauncher.getPrewarmState(),
        window.multiLauncher.listCodexAvailableModels()
      ]);
      setQuotas(allQuotas);
      setPrewarmState(state);
      setCodexCatalog(catalog);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingQuotas(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadAllData();
  }, [loadAllData]);

  // Passive background refresh every 90 seconds while panel is open (0 quota cost)
  useEffect(() => {
    const timer = setInterval(() => {
      void window.multiLauncher
        .getAllQuotas()
        .then((res) => setQuotas(res))
        .catch(() => undefined);
    }, 90_000);
    return () => clearInterval(timer);
  }, []);

  async function handleRefreshSingle(profileId: string) {
    setRefreshingProfileId(profileId);
    try {
      const snap = await window.multiLauncher.getProfileQuota(profileId);
      setQuotas((prev) => {
        const idx = prev.findIndex((item) => item.profileId === profileId);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = snap;
          return copy;
        }
        return [...prev, snap];
      });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshingProfileId(null);
    }
  }

  async function handleToggleMaster(patch: {
    codexPrewarmEnabled?: boolean;
    antigravityPrewarmEnabled?: boolean;
  }) {
    try {
      const next = await window.multiLauncher.updatePrewarmToggles(patch);
      setPrewarmState(next);
      onNotify(t(lang, "预热开关与系统计划任务已同步", "Prewarm toggle & schedules synced"));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRunProfilePrewarmNow(profile: ProfileRecord) {
    if (profile.engine === "antigravity" && !prewarmState.antigravityPrewarmEnabled) {
      onNotify(
        t(
          lang,
          "请先开启下方「启用 Antigravity 5h 窗口预热」开关",
          "Enable Antigravity prewarm toggle first"
        )
      );
      return;
    }
    setRunningProfileId(profile.id);
    try {
      const res = await window.multiLauncher.runPrewarmForProfileNow({
        profileId: profile.id,
        model:
          profile.engine === "codex"
            ? codexCatalog?.recommendedModel || "gpt-6-luna"
            : undefined,
        skipIfActive: true,
        autoCleanSession: true
      });
      setPrewarmState(res.state);
      setQuotas((prev) => {
        const idx = prev.findIndex((item) => item.profileId === profile.id);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = res.latestQuota;
          return copy;
        }
        return [...prev, res.latestQuota];
      });
      const firstRun = res.runs[0];
      onNotify(firstRun ? `${profile.name}: ${firstRun.message}` : t(lang, "预热执行完毕", "Done"));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningProfileId(null);
    }
  }

  function openNewPolicyEditor(requestedEngine?: EngineType) {
    const engine: EngineType =
      requestedEngine ??
      (engineTab === "antigravity"
        ? "antigravity"
        : "codex");

    if (engine === "antigravity" && !prewarmState.antigravityPrewarmEnabled) {
      onNotify(
        t(
          lang,
          "Antigravity 预热默认关闭，请先打开「启用 Antigravity 5h 窗口预热」开关",
          "Enable the Antigravity prewarm toggle first"
        )
      );
      return;
    }

    const eligibleIds = activeProfiles
      .filter((p) => {
        if (p.engine !== engine) return false;
        const q = quotaMap.get(p.id);
        if (q?.available) return q.supportsFiveHourPrewarm;
        return engine === "codex"
          ? p.auth.mode === "chatgpt_account"
          : p.auth.mode === "google_account";
      })
      .map((p) => p.id);

    setEditingId(undefined);
    setFormEngine(engine);
    setFormName(
      engine === "codex"
        ? t(lang, "Codex 工作日 07:00 预热", "Codex Weekday 07:00 Prewarm")
        : t(lang, "Antigravity 工作日 07:00 预热", "Antigravity Weekday 07:00 Prewarm")
    );
    setFormEnabled(true);
    setFormProfileIds(eligibleIds);
    setFormScheduleMode("weekly");
    setFormWeekdays(["MON", "TUE", "WED", "THU", "FRI"]);
    setFormOneTimeDate(tomorrowLocalDate());
    setFormLocalTime("07:00");
    setFormWakeToRun(true);
    setFormSkipIfActive(true);
    setFormStaggerSeconds(20);
    setFormModel(codexCatalog?.recommendedModel || "gpt-6-luna");
    setFormEffort("low");
    setFormAgyGroups(["gemini"]);
    setFormAgyGeminiModel("gemini-helium-low");
    setFormAgyClaudeModel("claude-sonnet-5.5");
    setFormMessage(DEFAULT_PREWARM_MESSAGE);
    setFormCompactPrompt(false);
    setFormAutoClean(true);
    setEditorOpen(true);
  }

  function openEditPolicyEditor(policy: PrewarmPolicy) {
    setEditingId(policy.id);
    setFormEngine(policy.engine);
    setFormName(policy.name);
    setFormEnabled(policy.enabled);
    setFormProfileIds(policy.profileIds);
    setFormScheduleMode(policy.scheduleMode);
    setFormWeekdays(policy.weekdays.length ? policy.weekdays : ["MON", "TUE", "WED", "THU", "FRI"]);
    setFormOneTimeDate(policy.oneTimeDate || tomorrowLocalDate());
    setFormLocalTime(policy.localTime || "07:00");
    setFormWakeToRun(policy.wakeToRun);
    setFormSkipIfActive(policy.skipIfActive);
    setFormStaggerSeconds(policy.staggerSeconds);
    setFormModel(policy.model || codexCatalog?.recommendedModel || "gpt-6-luna");
    setFormEffort(policy.reasoningEffort || "low");
    setFormAgyGroups(policy.antigravityGroups?.length ? policy.antigravityGroups : ["gemini"]);
    setFormAgyGeminiModel(policy.antigravityModels?.gemini || "gemini-helium-low");
    setFormAgyClaudeModel(policy.antigravityModels?.claude_gpt || "claude-sonnet-5.5");
    setFormMessage(policy.message || DEFAULT_PREWARM_MESSAGE);
    setFormCompactPrompt(Boolean(policy.compactSystemPrompt));
    setFormAutoClean(policy.autoCleanSession !== false);
    setEditorOpen(true);
  }

  async function handleSavePolicy() {
    if (formProfileIds.length === 0) {
      onNotify(t(lang, "请至少勾选一个目标账号", "Select at least one target profile"));
      return;
    }
    if (formScheduleMode === "weekly" && formWeekdays.length === 0) {
      onNotify(t(lang, "请至少选择一个重复星期", "Select at least one weekday"));
      return;
    }
    setSavingPolicy(true);
    try {
      if (formEnabled) {
        if (formEngine === "codex" && !prewarmState.codexPrewarmEnabled) {
          await window.multiLauncher.updatePrewarmToggles({ codexPrewarmEnabled: true });
        } else if (formEngine === "antigravity" && !prewarmState.antigravityPrewarmEnabled) {
          await window.multiLauncher.updatePrewarmToggles({ antigravityPrewarmEnabled: true });
        }
      }
      const res = await window.multiLauncher.upsertPrewarmPolicy({
        id: editingId,
        name: formName,
        engine: formEngine,
        enabled: formEnabled,
        profileIds: formProfileIds,
        scheduleMode: formScheduleMode,
        weekdays: formWeekdays,
        oneTimeDate: formScheduleMode === "once" ? formOneTimeDate : undefined,
        localTime: formLocalTime,
        wakeToRun: formWakeToRun,
        skipIfActive: formSkipIfActive,
        staggerSeconds: formStaggerSeconds,
        model: formEngine === "codex" ? formModel : formAgyGeminiModel,
        reasoningEffort: formEffort,
        antigravityGroups: formEngine === "antigravity" ? formAgyGroups : undefined,
        antigravityModels:
          formEngine === "antigravity"
            ? { gemini: formAgyGeminiModel, claude_gpt: formAgyClaudeModel }
            : undefined,
        message: formMessage,
        compactSystemPrompt: formEngine === "codex" ? formCompactPrompt : false,
        autoCleanSession: formAutoClean
      });
      setPrewarmState(res.state);
      setEditorOpen(false);
      onNotify(
        res.policy.schedulerMessage || t(lang, "预热规则已保存并同步计划任务", "Policy saved")
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  }

  async function handleDeletePolicy(policyId: string) {
    try {
      const next = await window.multiLauncher.deletePrewarmPolicy(policyId);
      setPrewarmState(next);
      onNotify(t(lang, "预热规则与计划任务已删除", "Prewarm policy deleted"));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRunPolicyNow(policyId: string) {
    setRunningPolicyId(policyId);
    try {
      const res = await window.multiLauncher.runPrewarmPolicyNow(policyId);
      setPrewarmState(res.state);
      const updatedQuotas = await window.multiLauncher.getAllQuotas();
      setQuotas(updatedQuotas);
      const sent = res.runs.filter((r) => r.outcome === "sent").length;
      const skipped = res.runs.filter((r) => r.outcome.startsWith("skipped_")).length;
      const failed = res.runs.filter((r) => r.outcome === "failed").length;
      onNotify(
        t(
          lang,
          `预热执行完成：激活 ${sent} · 跳过 ${skipped} · 失败 ${failed}`,
          `Finished: sent ${sent} · skipped ${skipped} · failed ${failed}`
        )
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningPolicyId(null);
    }
  }

  const filteredQuotas = useMemo(() => {
    const list =
      engineTab === "all" ? quotas : quotas.filter((q) => q.engine === engineTab);
    return [...list].sort((a, b) => {
      if (a.engine !== b.engine) return a.engine === "codex" ? -1 : 1;
      return a.profileName.localeCompare(b.profileName);
    });
  }, [quotas, engineTab]);

  const filteredPolicies = useMemo(
    () =>
      engineTab === "all"
        ? prewarmState.policies
        : prewarmState.policies.filter((p) => p.engine === engineTab),
    [prewarmState.policies, engineTab]
  );

  const filteredRuns = useMemo(
    () =>
      engineTab === "all"
        ? prewarmState.runs
        : prewarmState.runs.filter((r) => r.engine === engineTab),
    [prewarmState.runs, engineTab]
  );

  const activeFiveHourCount = filteredQuotas.filter((q) => q.hasActiveFiveHourWindow).length;
  const idlePrewarmableCount = filteredQuotas.filter(
    (q) => q.supportsFiveHourPrewarm && !q.hasActiveFiveHourWindow
  ).length;
  const scheduledRuleCount = filteredPolicies.filter(
    (p) => p.schedulerState === "scheduled"
  ).length;
  const hasAntigravityProfiles = activeProfiles.some((p) => p.engine === "antigravity");

  const showCodexPrewarmToggle = engineTab === "all" || engineTab === "codex";
  const showAgyPrewarmToggle = engineTab === "all" || engineTab === "antigravity";
  const canCreatePolicyInCurrentTab =
    engineTab !== "antigravity" || prewarmState.antigravityPrewarmEnabled;

  const renderWindowRow = (w: QuotaWindowSnapshot) => {
    const remaining = resolveRemainingPercent(w);
    const barWidth = remaining ?? 0;
    const tone = remainingTone(remaining);
    const isIdle5h = w.kind === "five_hour" && !w.active;
    const isDepleted = remaining !== null && remaining <= 0;

    return (
      <div key={`${w.groupId}-${w.label}`} className="quota-window-row">
        <div className="quota-window-head">
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className="quota-window-label">{w.label}</span>
            {w.kind === "five_hour" && (
              <span className={`quota-pill ${isDepleted ? "depleted" : w.active ? "active" : "idle"}`}>
                {isDepleted
                  ? t(lang, "已耗尽", "Depleted")
                  : w.active
                    ? t(lang, "计时中", "Active")
                    : t(lang, "未激活", "Idle")}
              </span>
            )}
            {w.confidence === "estimated" && (
              <span className="quota-pill warn">{t(lang, "外推", "Est.")}</span>
            )}
          </div>
          <span className={`quota-window-pct ${tone}`}>
            {remaining !== null
              ? `${Math.round(remaining)}% ${t(lang, "剩余", "left")}`
              : "-"}
          </span>
        </div>
        <div className={`quota-bar-track ${isDepleted ? "depleted" : ""}`}>
          <div
            className={`quota-bar-fill ${tone}`}
            style={{ width: `${Math.max(0, Math.min(100, barWidth))}%` }}
          />
        </div>
        <div className="quota-window-meta">
          <Clock size={11} />
          <span>{formatResetCountdown(w.resetsAt, lang, isIdle5h)}</span>
        </div>
      </div>
    );
  };

  const editorEligibleProfiles = useMemo(
    () => activeProfiles.filter((p) => p.engine === formEngine),
    [activeProfiles, formEngine]
  );

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">
            {t(lang, "额度看护与 5h 窗口预热", "Quota Guard & 5h Window Prewarm")}
          </h1>
          <p className="page-subtitle">
            {t(
              lang,
              "常驻双引擎实时剩余额度看护（0 消耗查询），按需开启对应引擎的 5h 定时预热。",
              "Always-on dual-engine remaining quota dashboard (zero-cost reads) with opt-in per-engine 5h prewarm."
            )}
          </p>
        </div>
        <div className="btn-group">
          <div className="engine-filter-tabs" style={{ width: 240 }}>
            <button
              className={`filter-tab ${engineTab === "all" ? "active" : ""}`}
              onClick={() => setEngineTab("all")}
            >
              {t(lang, "全部", "All")}
            </button>
            <button
              className={`filter-tab ${engineTab === "codex" ? "active" : ""}`}
              onClick={() => setEngineTab("codex")}
            >
              Codex
            </button>
            <button
              className={`filter-tab ${engineTab === "antigravity" ? "active" : ""}`}
              onClick={() => setEngineTab("antigravity")}
            >
              Antigravity
            </button>
          </div>
          <button
            className="btn"
            onClick={() => void loadAllData()}
            disabled={loadingQuotas}
          >
            <RefreshCw size={15} className={loadingQuotas ? "spin" : ""} />
            <span>{t(lang, "刷新额度", "Refresh")}</span>
          </button>
        </div>
      </div>

      <div className="stats-grid">
        <div className="stat-box">
          <div className="stat-label">{t(lang, "监控账号", "Monitored Profiles")}</div>
          <div className="stat-value">{scopedProfiles.length}</div>
        </div>
        <div className="stat-box">
          <div className="stat-label">{t(lang, "活跃 5h 窗口", "Active 5h Windows")}</div>
          <div className="stat-value" style={{ color: "var(--codex-color)" }}>
            {activeFiveHourCount}
          </div>
        </div>
        <div className="stat-box">
          <div className="stat-label">{t(lang, "待激活（空闲 5h）", "Idle 5h")}</div>
          <div className="stat-value" style={{ color: "var(--accent)" }}>
            {idlePrewarmableCount}
          </div>
        </div>
        <div className="stat-box">
          <div className="stat-label">{t(lang, "已调度预热规则", "Scheduled Rules")}</div>
          <div className="stat-value" style={{ color: "var(--agy-color)" }}>
            {scheduledRuleCount}
          </div>
        </div>
      </div>

      {/* Section 1: Always-on Live Quota Guard Dashboard */}
      <div className="surface-card">
        <div className="quota-section-head">
          <div>
            <h2 className="surface-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Activity size={18} color="var(--accent)" />
              <span>
                {engineTab === "codex"
                  ? t(lang, "Codex 实时剩余额度看护", "Codex Live Remaining Quota")
                  : engineTab === "antigravity"
                    ? t(lang, "Antigravity 实时剩余额度看护", "Antigravity Live Remaining Quota")
                    : t(lang, "实时剩余额度看护（常驻 · 双引擎）", "Live Remaining Quota (Always-On)")}
              </span>
            </h2>
            <p className="surface-desc" style={{ marginBottom: 0 }}>
              {engineTab === "codex"
                ? t(lang, "通过 codex app-server 零消耗实时拉取，进度条随消耗递减。", "Zero-cost live reads via codex app-server; bars drain as quota is consumed.")
                : engineTab === "antigravity"
                  ? t(lang, "通过官方 agy usage --json 零消耗实时拉取，按 Gemini / Claude 分组显示。", "Zero-cost live reads via agy usage --json by model group.")
                  : t(lang, "进度条展示剩余可用比例（随消耗递减）；0 消耗实时拉取。", "Bars show remaining allowance (draining as consumed) via zero-cost live reads.")}
            </p>
          </div>
        </div>

        {hasAntigravityProfiles && !envReport?.agyCliPath && engineTab !== "codex" && (
          <div className="banner-card" style={{ marginTop: 14, marginBottom: 14 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <Sparkles size={17} color="var(--agy-color)" />
              <div style={{ fontSize: 12.5 }}>
                <strong>
                  {t(
                    lang,
                    "未检测到官方 Antigravity CLI (agy)",
                    "Official Antigravity CLI (agy) not detected"
                  )}
                </strong>
                <span style={{ color: "var(--text-secondary)", marginLeft: 8 }}>
                  {t(
                    lang,
                    "安装 agy CLI 后即可在此零消耗实时查看 Antigravity 的 Gemini / Claude 分组剩余额度。",
                    "Install agy CLI to unlock live Gemini/Claude group quotas here."
                  )}
                </span>
              </div>
            </div>
            <button
              className="btn"
              onClick={() =>
                void window.multiLauncher.openExternalUrl(
                  "https://antigravity.google/download/?os=windows"
                )
              }
            >
              <ExternalLink size={13} />
              <span>{t(lang, "官方下载页", "Download agy")}</span>
            </button>
          </div>
        )}

        {filteredQuotas.length === 0 ? (
          <div style={{ fontSize: 13.5, color: "var(--text-muted)", padding: "18px 0" }}>
            {loadingQuotas
              ? t(lang, "正在读取各账号实时额度...", "Loading live quotas...")
              : t(lang, "当前筛选下暂无活跃账号配置。", "No active profiles for this filter.")}
          </div>
        ) : (
          <div className="quota-cards-grid" style={{ marginTop: 16 }}>
            {filteredQuotas.map((q) => {
              const prof = profileMap.get(q.profileId);
              const isAgyLocked =
                q.engine === "antigravity" && !prewarmState.antigravityPrewarmEnabled;
              const canManualPrewarm =
                Boolean(prof) &&
                !isAgyLocked &&
                (q.supportsFiveHourPrewarm || (!q.available && q.source !== "unsupported"));

              return (
                <div key={q.profileId} className="quota-card">
                  <div className="quota-card-header">
                    <div
                      style={{ display: "flex", alignItems: "flex-start", gap: 8, minWidth: 0, flex: 1, cursor: "pointer" }}
                      onClick={() => onSelectProfile(q.profileId)}
                    >
                      <span
                        className="profile-color-dot"
                        style={{
                          marginTop: 5,
                          backgroundColor:
                            prof?.appearance.iconBackgroundColor ??
                            (q.engine === "codex" ? "#10B981" : "#4F46E5")
                        }}
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="quota-card-title">
                          <span className="quota-card-name">{q.profileName}</span>
                          <span className={`engine-badge ${q.engine}`}>
                            {q.engine === "codex" ? "Codex" : "AGY"}
                          </span>
                          {q.planType && (
                            <span className="quota-pill plan">{q.planType.toUpperCase()}</span>
                          )}
                        </div>
                        <div className="quota-card-sub" title={q.accountEmail || q.accountLabel || ""}>
                          {q.accountEmail || q.accountLabel || sourceLabel(q.source, lang)}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                      <button
                        className="icon-btn"
                        title={t(lang, "单账号刷新额度 (0消耗)", "Refresh quota")}
                        disabled={refreshingProfileId === q.profileId}
                        onClick={() => void handleRefreshSingle(q.profileId)}
                      >
                        <RefreshCw
                          size={13}
                          className={refreshingProfileId === q.profileId ? "spin" : ""}
                        />
                      </button>
                      {prof && (
                        <button
                          className="btn"
                          style={{ padding: "4px 9px", fontSize: 12 }}
                          disabled={!canManualPrewarm || runningProfileId === q.profileId}
                          title={
                            isAgyLocked
                              ? t(
                                  lang,
                                  "Antigravity 预热默认关闭，请在下方打开开关后使用",
                                  "Enable Antigravity prewarm toggle below first"
                                )
                              : !canManualPrewarm
                                ? q.reason || t(lang, "该账号不支持 5h 窗口预热", "Not eligible for 5h prewarm")
                                : t(lang, "立即发送极轻量消息激活 5h 窗口（已激活将自动跳过）", "Prewarm 5h window now")
                          }
                          onClick={() => void handleRunProfilePrewarmNow(prof)}
                        >
                          <Flame size={13} />
                          <span>
                            {runningProfileId === q.profileId
                              ? t(lang, "预热中...", "Running...")
                              : t(lang, "预热", "Prewarm")}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>

                  {q.windows.length > 0 ? (
                    <div className="quota-windows-list">
                      {q.windows.map(renderWindowRow)}
                    </div>
                  ) : (
                    <div className="quota-empty-reason">
                      {q.reason || t(lang, "暂无可用配额窗口数据。", "No quota windows available.")}
                    </div>
                  )}

                  <div className="quota-card-footer">
                    <span>{sourceLabel(q.source, lang)}</span>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {q.resetCreditsAvailable > 0 && (
                        <span className="quota-pill credit">
                          {t(lang, `含 ${q.resetCreditsAvailable} 张重置券`, `${q.resetCreditsAvailable} reset credit`)}
                        </span>
                      )}
                      {q.reason && q.windows.length > 0 && (
                        <span title={q.reason} style={{ color: "var(--warning)" }}>
                          <AlertTriangle size={12} />
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 2: Scoped Optional 5h Window Prewarm Controls & Policies */}
      <div className="surface-card">
        <div className="quota-section-head" style={{ marginBottom: 14 }}>
          <div>
            <h2 className="surface-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <CalendarClock size={18} color="var(--codex-color)" />
              <span>
                {engineTab === "codex"
                  ? t(lang, "Codex 5h 窗口定时预热（可选）", "Codex 5h Prewarm (Optional)")
                  : engineTab === "antigravity"
                    ? t(lang, "Antigravity 5h 窗口定时预热（可选）", "Antigravity 5h Prewarm (Optional)")
                    : t(lang, "5h 窗口定时预热（可选）", "5h Window Prewarm (Optional)")}
              </span>
            </h2>
            <p className="surface-desc" style={{ marginBottom: 0 }}>
              {t(
                lang,
                "通过 Windows 计划任务按时无窗口触发，关闭管理器也能执行，零聊天记录污染。",
                "Triggered headless via Windows Task Scheduler (works when manager is closed) with zero history clutter."
              )}
            </p>
          </div>
          <div className="btn-group">
            <button
              className="btn"
              onClick={async () => {
                try {
                  const synced = await window.multiLauncher.syncPrewarmSchedules();
                  setPrewarmState(synced);
                  onNotify(t(lang, "已同步系统计划任务", "Schedules synced"));
                } catch (err) {
                  onNotify(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              <ShieldCheck size={14} />
              <span>{t(lang, "校验任务", "Sync")}</span>
            </button>
            <button
              className="btn btn-primary"
              disabled={!canCreatePolicyInCurrentTab}
              title={
                !canCreatePolicyInCurrentTab
                  ? t(lang, "请先打开下方 Antigravity 预热开关", "Enable Antigravity prewarm toggle first")
                  : undefined
              }
              onClick={() => openNewPolicyEditor()}
            >
              <Plus size={14} />
              <span>{t(lang, "新建预热规则", "New Rule")}</span>
            </button>
          </div>
        </div>

        {/* Scoped Engine Prewarm Toggle(s) — only show matching engine(s) */}
        <div
          className={showCodexPrewarmToggle && showAgyPrewarmToggle ? "form-row-2" : ""}
          style={{ marginBottom: 14 }}
        >
          {showCodexPrewarmToggle && (
            <label className="toggle-card" style={{ cursor: "pointer" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Terminal size={18} color="var(--codex-color)" />
                <div>
                  <div style={{ fontWeight: 650, fontSize: 13.5 }}>
                    {t(lang, "启用 Codex 5h 窗口预热", "Enable Codex 5h Prewarm")}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                    {t(
                      lang,
                      `默认 ${codexCatalog?.recommendedModel ?? "gpt-6-luna"} (low) · --ephemeral 零聊天记录落盘`,
                      `Default ${codexCatalog?.recommendedModel ?? "gpt-6-luna"} (low) · --ephemeral`
                    )}
                  </div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={prewarmState.codexPrewarmEnabled}
                onChange={(e) =>
                  void handleToggleMaster({ codexPrewarmEnabled: e.target.checked })
                }
              />
            </label>
          )}

          {showAgyPrewarmToggle && (
            <label className="toggle-card" style={{ cursor: "pointer" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Sparkles size={18} color="var(--agy-color)" />
                <div>
                  <div style={{ fontWeight: 650, fontSize: 13.5 }}>
                    {t(
                      lang,
                      "启用 Antigravity 5h 窗口预热（默认关闭）",
                      "Enable Antigravity 5h Prewarm (Off by default)"
                    )}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                    {t(
                      lang,
                      "需安装 agy CLI · 分组预热并自动清理临时会话",
                      "Requires agy CLI · per-group prewarm with auto cleanup"
                    )}
                  </div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={prewarmState.antigravityPrewarmEnabled}
                onChange={(e) =>
                  void handleToggleMaster({ antigravityPrewarmEnabled: e.target.checked })
                }
              />
            </label>
          )}
        </div>

        {/* Policies list (no duplicate create button inside empty state) */}
        {filteredPolicies.length === 0 ? (
          <div className="quota-empty-inline">
            {t(
              lang,
              "暂无预热规则，点击右上角「新建预热规则」即可配置定时激活。",
              "No prewarm rules yet. Click “New Rule” above to schedule one."
            )}
          </div>
        ) : (
          <div className="running-list">
            {filteredPolicies.map((policy) => {
              const masterOn =
                policy.engine === "codex"
                  ? prewarmState.codexPrewarmEnabled
                  : prewarmState.antigravityPrewarmEnabled;
              const schedChipClass =
                policy.schedulerState === "scheduled"
                  ? "pass"
                  : policy.schedulerState === "error"
                    ? "fail"
                    : "warn";
              const targetNames = policy.profileIds
                .map((id) => profileMap.get(id)?.name ?? id)
                .join(", ");
              const scheduleText =
                policy.scheduleMode === "once"
                  ? `${t(lang, "单次", "Once")} ${policy.oneTimeDate ?? ""} ${policy.localTime}`
                  : `${t(lang, "每周", "Weekly")} ${policy.weekdays.join(",")} ${policy.localTime}`;

              return (
                <div key={policy.id} className="prewarm-policy-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 14 }}>{policy.name}</strong>
                      {engineTab === "all" && (
                        <span className={`engine-badge ${policy.engine}`}>
                          {policy.engine === "codex" ? "Codex" : "Antigravity"}
                        </span>
                      )}
                      <span className={`status-chip ${schedChipClass}`} style={{ padding: "2px 8px", fontSize: 11 }}>
                        {policy.schedulerState === "scheduled"
                          ? t(lang, "计划任务已生效", "Scheduled")
                          : policy.schedulerState === "error"
                            ? t(lang, "调度异常", "Error")
                            : !masterOn
                              ? t(lang, "总开关已关", "Engine Off")
                              : t(lang, "未调度", "Unscheduled")}
                      </span>
                      {policy.compactSystemPrompt && (
                        <span className="quota-pill plan">{t(lang, "精简模板", "Compact")}</span>
                      )}
                      {policy.wakeToRun && (
                        <span className="quota-pill idle">WakeToRun</span>
                      )}
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-secondary)", marginTop: 5 }}>
                      {scheduleText} · {t(lang, "账号", "Profiles")}: {targetNames || "-"} ·{" "}
                      {t(lang, "模型", "Model")}:{" "}
                      {policy.engine === "codex"
                        ? `${policy.model} (${policy.reasoningEffort})`
                        : (policy.antigravityGroups ?? ["gemini"]).join("+")}
                      {policy.staggerSeconds > 0 ? ` · ${t(lang, "错峰", "Stagger")} ${policy.staggerSeconds}s` : ""}
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 3 }}>
                      {policy.schedulerMessage || ""}
                      {policy.lastRunAt
                        ? ` · ${t(lang, "上次运行", "Last run")}: ${formatShortTime(policy.lastRunAt, lang)} (${policy.lastRunSummary ?? ""})`
                        : ""}
                    </div>
                  </div>

                  <div className="btn-group">
                    <button
                      className="btn"
                      disabled={runningPolicyId === policy.id}
                      onClick={() => void handleRunPolicyNow(policy.id)}
                    >
                      <Play size={13} />
                      <span>
                        {runningPolicyId === policy.id
                          ? t(lang, "执行中...", "Running...")
                          : t(lang, "立即执行", "Run Now")}
                      </span>
                    </button>
                    <button className="btn" onClick={() => openEditPolicyEditor(policy)}>
                      {t(lang, "编辑", "Edit")}
                    </button>
                    <button
                      className="btn btn-danger"
                      onClick={() => void handleDeletePolicy(policy.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 3: Recent Prewarm Run History (compact when empty) */}
      {filteredRuns.length > 0 && (
        <div className="surface-card">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 12
            }}
          >
            <h2 className="surface-title">
              {t(lang, "最近预热执行记录", "Recent Prewarm Runs")}
            </h2>
            <span className="count-pill">{filteredRuns.length}</span>
          </div>

          <div className="prewarm-runs-list">
            {filteredRuns.slice(0, 20).map((run) => {
              const badgeType =
                run.outcome === "sent"
                  ? "pass"
                  : run.outcome === "failed"
                    ? "fail"
                    : "warn";
              const outcomeText =
                run.outcome === "sent"
                  ? t(lang, "已激活", "Sent")
                  : run.outcome === "skipped_active"
                    ? t(lang, "跳过·窗口活跃", "Skipped (Active)")
                    : run.outcome === "skipped_unsupported"
                      ? t(lang, "跳过·无5h窗口", "Skipped (No 5h)")
                      : t(lang, "失败", "Failed");
              const beforeRem =
                run.beforeUsedPercent !== null && run.beforeUsedPercent !== undefined
                  ? Math.max(0, Math.round((100 - run.beforeUsedPercent) * 10) / 10)
                  : null;
              const afterRem =
                run.afterUsedPercent !== null && run.afterUsedPercent !== undefined
                  ? Math.max(0, Math.round((100 - run.afterUsedPercent) * 10) / 10)
                  : null;
              return (
                <div key={run.id} className="prewarm-run-row">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className={`status-chip ${badgeType}`} style={{ padding: "2px 8px", fontSize: 11 }}>
                      {outcomeText}
                    </span>
                    <strong style={{ fontSize: 13 }}>{run.profileName}</strong>
                    {engineTab === "all" && (
                      <span className={`engine-badge ${run.engine}`}>{run.engine}</span>
                    )}
                    {run.model && <span className="mono-text">{run.model}</span>}
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      {formatShortTime(run.finishedAt, lang)}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 4 }}>
                    {run.message}
                    {run.afterResetsAt
                      ? ` · ${t(lang, "新重置时间", "New reset")}: ${formatShortTime(run.afterResetsAt, lang)}`
                      : ""}
                    {beforeRem !== null && afterRem !== null
                      ? ` · ${t(lang, "5h 剩余", "5h left")}: ${beforeRem}% → ${afterRem}%`
                      : ""}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Policy Editor Modal */}
      {editorOpen && (
        <div className="modal-backdrop" onClick={() => setEditorOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h2 style={{ margin: 0, fontSize: 18 }}>
                  {editingId
                    ? t(lang, "编辑 5h 窗口预热规则", "Edit Prewarm Rule")
                    : t(lang, "新建 5h 窗口预热规则", "Create Prewarm Rule")}
                </h2>
                <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
                  {t(
                    lang,
                    "保存后自动注册 Windows 计划任务，无需常驻界面。",
                    "Registers a Windows Task Scheduler job automatically."
                  )}
                </p>
              </div>
              <button className="icon-btn" onClick={() => setEditorOpen(false)}>
                <X size={16} />
              </button>
            </div>

            <div className="modal-body">
              <div className="form-grid">
                <div className="form-row-2">
                  <div className="field-group">
                    <label className="field-label">{t(lang, "规则名称", "Rule Name")}</label>
                    <input
                      className="text-input"
                      value={formName}
                      onChange={(e) => setFormName(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label className="field-label">{t(lang, "目标引擎", "Engine")}</label>
                    <select
                      className="select-input"
                      value={formEngine}
                      disabled={Boolean(editingId) || engineTab !== "all"}
                      onChange={(e) => {
                        const nextEng = e.target.value as EngineType;
                        setFormEngine(nextEng);
                        setFormProfileIds(
                          activeProfiles
                            .filter((p) => p.engine === nextEng)
                            .map((p) => p.id)
                        );
                      }}
                    >
                      <option value="codex">OpenAI Codex</option>
                      <option
                        value="antigravity"
                        disabled={!prewarmState.antigravityPrewarmEnabled}
                      >
                        Google Antigravity
                        {!prewarmState.antigravityPrewarmEnabled
                          ? t(lang, "（请先在 Antigravity 页开启开关）", " (Enable toggle first)")
                          : ""}
                      </option>
                    </select>
                  </div>
                </div>

                {/* Target Profiles Multi-Select */}
                <div className="field-group">
                  <label className="field-label">
                    {t(lang, "选择要预热的账号（可多选，自动错峰执行）", "Target Profiles")}
                  </label>
                  <div className="prewarm-profile-picker">
                    {editorEligibleProfiles.length === 0 ? (
                      <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                        {t(lang, "该引擎暂无活跃配置。", "No active profiles for this engine.")}
                      </span>
                    ) : (
                      editorEligibleProfiles.map((p) => {
                        const q = quotaMap.get(p.id);
                        const checked = formProfileIds.includes(p.id);
                        const nonFiveHour = Boolean(q?.available && !q.supportsFiveHourPrewarm);
                        return (
                          <label key={p.id} className="prewarm-profile-chip">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setFormProfileIds((prev) => Array.from(new Set([...prev, p.id])));
                                } else {
                                  setFormProfileIds((prev) => prev.filter((id) => id !== p.id));
                                }
                              }}
                            />
                            <span>{p.name}</span>
                            {q?.planType && (
                              <span className="quota-pill plan">{q.planType.toUpperCase()}</span>
                            )}
                            {nonFiveHour && (
                              <span className="quota-pill warn">
                                {t(lang, "无5h窗口", "No 5h")}
                              </span>
                            )}
                          </label>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Schedule Mode & Time */}
                <div className="form-row-2">
                  <div className="field-group">
                    <label className="field-label">{t(lang, "调度模式", "Schedule Mode")}</label>
                    <select
                      className="select-input"
                      value={formScheduleMode}
                      onChange={(e) => setFormScheduleMode(e.target.value as PrewarmScheduleMode)}
                    >
                      <option value="weekly">{t(lang, "每周重复", "Weekly")}</option>
                      <option value="once">{t(lang, "指定日期单次", "One-time Date")}</option>
                    </select>
                  </div>
                  <div className="field-group">
                    <label className="field-label">{t(lang, "触发时间 (24小时制)", "Trigger Time")}</label>
                    <input
                      type="time"
                      className="text-input"
                      value={formLocalTime}
                      onChange={(e) => setFormLocalTime(e.target.value)}
                    />
                  </div>
                </div>

                {formScheduleMode === "weekly" ? (
                  <div className="field-group">
                    <label className="field-label">{t(lang, "重复星期", "Weekdays")}</label>
                    <div className="weekday-pill-row">
                      {WEEKDAY_ITEMS.map((item) => {
                        const selected = formWeekdays.includes(item.code);
                        return (
                          <button
                            key={item.code}
                            type="button"
                            className={`weekday-pill ${selected ? "selected" : ""}`}
                            onClick={() =>
                              setFormWeekdays((prev) =>
                                prev.includes(item.code)
                                  ? prev.filter((d) => d !== item.code)
                                  : [...prev, item.code]
                              )
                            }
                          >
                            {lang === "zh-CN" ? `周${item.zh}` : item.en}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="field-group">
                    <label className="field-label">{t(lang, "执行日期", "Date")}</label>
                    <input
                      type="date"
                      className="text-input"
                      value={formOneTimeDate}
                      onChange={(e) => setFormOneTimeDate(e.target.value)}
                    />
                  </div>
                )}

                {/* Engine-specific Model Settings */}
                {formEngine === "codex" ? (
                  <>
                    <div className="form-row-2">
                      <div className="field-group">
                        <label className="field-label">
                          {t(lang, "预热模型（动态读取 models_cache.json）", "Prewarm Model")}
                        </label>
                        <select
                          className="select-input"
                          value={formModel}
                          onChange={(e) => setFormModel(e.target.value)}
                        >
                          {(codexCatalog?.models ?? []).map((m) => (
                            <option key={m.slug} value={m.slug}>
                              {m.slug}
                              {m.slug === codexCatalog?.recommendedModel
                                ? t(lang, "（推荐·最省）", " (Recommended)")
                                : m.isLegacy
                                  ? t(lang, "（Legacy·即将下线）", " (Legacy)")
                                  : ""}
                            </option>
                          ))}
                          {!(codexCatalog?.models ?? []).some((m) => m.slug === formModel) && (
                            <option value={formModel}>{formModel}</option>
                          )}
                        </select>
                      </div>
                      <div className="field-group">
                        <label className="field-label">
                          {t(lang, "推理深度", "Reasoning Effort")}
                        </label>
                        <select
                          className="select-input"
                          value={formEffort}
                          onChange={(e) => setFormEffort(e.target.value as "low" | "medium")}
                        >
                          <option value="low">low（最低消耗·推荐）</option>
                          <option value="medium">medium</option>
                        </select>
                      </div>
                    </div>

                    <label className="toggle-card" style={{ cursor: "pointer" }}>
                      <div>
                        <div style={{ fontWeight: 650, fontSize: 13 }}>
                          {t(
                            lang,
                            "精简系统模板进一步省 Token（实验性 · 失败自动回退）",
                            "Compact System Prompt (Experimental, auto-fallback)"
                          )}
                        </div>
                        <div className="field-hint">
                          {t(
                            lang,
                            "将系统模板从 ~59k 字符压缩至 ~36k 字符（省 ~39%）；若后端校验不兼容自动回退官方模板。",
                            "Compresses developer prompt (~39% fewer input tokens); auto-falls back if rejected."
                          )}
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={formCompactPrompt}
                        onChange={(e) => setFormCompactPrompt(e.target.checked)}
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <div className="field-group">
                      <label className="field-label">
                        {t(
                          lang,
                          "要激活的 Antigravity 配额组（Gemini 与 Claude/GPT 池独立）",
                          "Antigravity Quota Groups"
                        )}
                      </label>
                      <div className="prewarm-profile-picker">
                        <label className="prewarm-profile-chip">
                          <input
                            type="checkbox"
                            checked={formAgyGroups.includes("gemini")}
                            onChange={(e) =>
                              setFormAgyGroups((prev) =>
                                e.target.checked
                                  ? Array.from(new Set([...prev, "gemini"]))
                                  : prev.filter((g) => g !== "gemini")
                              )
                            }
                          />
                          <span>Gemini 组</span>
                        </label>
                        <label className="prewarm-profile-chip">
                          <input
                            type="checkbox"
                            checked={formAgyGroups.includes("claude_gpt")}
                            onChange={(e) =>
                              setFormAgyGroups((prev) =>
                                e.target.checked
                                  ? Array.from(new Set([...prev, "claude_gpt"]))
                                  : prev.filter((g) => g !== "claude_gpt")
                              )
                            }
                          />
                          <span>Claude / GPT 组</span>
                        </label>
                      </div>
                    </div>

                    <div className="form-row-2">
                      <div className="field-group">
                        <label className="field-label">Gemini 组最轻模型 Slug</label>
                        <input
                          className="text-input"
                          value={formAgyGeminiModel}
                          onChange={(e) => setFormAgyGeminiModel(e.target.value)}
                        />
                      </div>
                      <div className="field-group">
                        <label className="field-label">Claude / GPT 组最轻模型 Slug</label>
                        <input
                          className="text-input"
                          value={formAgyClaudeModel}
                          onChange={(e) => setFormAgyClaudeModel(e.target.value)}
                        />
                      </div>
                    </div>

                    <label className="toggle-card" style={{ cursor: "pointer" }}>
                      <div>
                        <div style={{ fontWeight: 650, fontSize: 13 }}>
                          {t(
                            lang,
                            "预热完成后自动删除临时会话（零聊天记录污染）",
                            "Auto-clean temporary session after prewarm"
                          )}
                        </div>
                        <div className="field-hint">
                          {t(
                            lang,
                            "拿到 conversation_id 后立即执行 agy conversations clean <id> --yes。",
                            "Runs agy conversations clean <id> --yes immediately after prewarm."
                          )}
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={formAutoClean}
                        onChange={(e) => setFormAutoClean(e.target.checked)}
                      />
                    </label>
                  </>
                )}

                <div className="field-group">
                  <label className="field-label">
                    {t(lang, "轻量预热消息", "Minimal Prewarm Prompt")}
                  </label>
                  <input
                    className="text-input"
                    maxLength={240}
                    value={formMessage}
                    onChange={(e) => setFormMessage(e.target.value)}
                  />
                </div>

                <div className="form-row-2">
                  <div className="field-group">
                    <label className="field-label">
                      {t(lang, "多账号错峰间隔（秒）", "Multi-profile Stagger (sec)")}
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={300}
                      className="text-input"
                      value={formStaggerSeconds}
                      onChange={(e) => setFormStaggerSeconds(Number(e.target.value) || 0)}
                    />
                  </div>
                  <div className="field-group" style={{ justifyContent: "flex-end" }}>
                    <label className="checkbox-row" style={{ padding: "8px 0" }}>
                      <input
                        type="checkbox"
                        checked={formEnabled}
                        onChange={(e) => setFormEnabled(e.target.checked)}
                      />
                      <span>{t(lang, "启用该规则", "Enable this rule")}</span>
                    </label>
                  </div>
                </div>

                <div className="form-row-2">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={formSkipIfActive}
                      onChange={(e) => setFormSkipIfActive(e.target.checked)}
                    />
                    <span>{t(lang, "5h 窗口已活跃时自动跳过", "Skip if 5h window already active")}</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={formWakeToRun}
                      onChange={(e) => setFormWakeToRun(e.target.checked)}
                    />
                    <span>{t(lang, "允许唤醒睡眠电脑 (WakeToRun)", "Wake sleeping PC (WakeToRun)")}</span>
                  </label>
                </div>
              </div>
            </div>

            <div className="modal-footer">
              <button className="btn" onClick={() => setEditorOpen(false)}>
                {t(lang, "取消", "Cancel")}
              </button>
              <button
                className="btn btn-primary"
                disabled={savingPolicy}
                onClick={() => void handleSavePolicy()}
              >
                <Save size={14} />
                <span>
                  {savingPolicy
                    ? t(lang, "保存并同步中...", "Saving...")
                    : t(lang, "保存并注册计划任务", "Save & Schedule")}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
