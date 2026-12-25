import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Clock,
  ExternalLink,
  Flame,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Terminal
} from "lucide-react";
import type {
  AntigravityQuotaGroup,
  CodexModelsCatalogResult,
  EngineAutoPrewarmConfig,
  EngineType,
  EnvironmentReport,
  LanguageCode,
  PrewarmConfigState,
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

function formatResetCountdown(iso: string | null, lang: LanguageCode, inactiveFiveHour: boolean): string {
  if (inactiveFiveHour) {
    return t(lang, "窗口停滞（待首条消息激活 5h 计时）", "Stalled (waiting for first request to start 5h timer)");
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

interface EngineAutoCardProps {
  lang: LanguageCode;
  engine: EngineType;
  config: EngineAutoPrewarmConfig;
  codexCatalog: CodexModelsCatalogResult | null;
  sweeping: boolean;
  syncingSchedule: boolean;
  onToggleEnabled: (engine: EngineType, enabled: boolean) => Promise<void>;
  onSaveSettings: (config: EngineAutoPrewarmConfig) => Promise<void>;
  onSweepNow: (engine: EngineType) => Promise<void>;
  onRetrySchedule: () => Promise<void>;
}

const EngineAutoKeepAliveCard: React.FC<EngineAutoCardProps> = ({
  lang,
  engine,
  config,
  codexCatalog,
  sweeping,
  syncingSchedule,
  onToggleEnabled,
  onSaveSettings,
  onSweepNow,
  onRetrySchedule
}) => {
  const [draft, setDraft] = useState<EngineAutoPrewarmConfig>(config);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(config);
  }, [config]);

  const isCodex = engine === "codex";
  const dirty = JSON.stringify(draft) !== JSON.stringify(config);

  const chipClass = !config.enabled
    ? "warn"
    : config.schedulerState === "scheduled"
      ? "pass"
      : config.schedulerState === "in_app_only"
        ? "warn"
        : "fail";

  return (
    <div className="auto-keepalive-card">
      <div className="auto-keepalive-head">
        <label className="auto-keepalive-toggle">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(e) => void onToggleEnabled(engine, e.target.checked)}
          />
          {isCodex ? (
            <Terminal size={17} color="var(--codex-color)" />
          ) : (
            <Sparkles size={17} color="var(--agy-color)" />
          )}
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 14 }}>
                {isCodex
                  ? t(lang, "自动保持 Codex 5h 窗口运转（防停滞）", "Auto Keep-Alive Codex 5h Windows")
                  : t(
                      lang,
                      "自动保持 Antigravity 5h 窗口运转（默认关闭）",
                      "Auto Keep-Alive Antigravity 5h Windows (Off by default)"
                    )}
              </strong>
              <span className={`status-chip ${chipClass}`} style={{ padding: "2px 8px", fontSize: 11 }}>
                {config.enabled
                  ? config.schedulerState === "scheduled"
                    ? t(lang, `后台计划任务 · 每 ${config.intervalMinutes} 分钟`, `Scheduled · Every ${config.intervalMinutes}m`)
                    : t(lang, `应用内巡检 · 每 ${config.intervalMinutes} 分钟`, `In-app · Every ${config.intervalMinutes}m`)
                  : t(lang, "已关闭", "Off")}
              </span>
            </div>
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
              {isCodex
                ? t(
                    lang,
                    "后台自动检测所有 Codex 账号，发现 5h 停滞立即用最轻模型无痕激活（--ephemeral 零聊天记录，自动跳过已计时/Free/周耗尽账号）。",
                    "Automatically detects stalled 5h Codex accounts and activates them via --ephemeral (zero chat history)."
                  )
                : t(
                    lang,
                    "需安装官方 agy CLI；自动激活停滞配额组后立即清理临时会话（零历史污染）。",
                    "Requires agy CLI; activates stalled groups and auto-cleans temporary sessions."
                  )}
            </div>
          </div>
        </label>

        <div className="btn-group" style={{ flexShrink: 0 }}>
          <button
            className="btn"
            disabled={sweeping || (!isCodex && !config.enabled)}
            title={
              !isCodex && !config.enabled
                ? t(lang, "请先打开左侧 Antigravity 自动预热开关", "Enable Antigravity auto-prewarm first")
                : t(lang, "立刻扫描并激活所有当前停滞的 5h 账号", "Scan and activate all currently stalled 5h accounts")
            }
            onClick={() => void onSweepNow(engine)}
          >
            <Flame size={14} />
            <span>
              {sweeping
                ? t(lang, "巡检激活中...", "Sweeping...")
                : t(lang, "立即巡检激活", "Sweep Now")}
            </span>
          </button>
        </div>
      </div>

      {/* Compact inline settings */}
      <div className="auto-keepalive-grid">
        <div className="field-group">
          <label className="field-label">{t(lang, "后台巡检周期", "Sweep Interval")}</label>
          <select
            className="select-input"
            value={draft.intervalMinutes}
            onChange={(e) =>
              setDraft((prev) => ({
                ...prev,
                intervalMinutes: Number(e.target.value) as 15 | 30 | 60
              }))
            }
          >
            <option value={15}>{t(lang, "每 15 分钟（推荐）", "Every 15 min (Recommended)")}</option>
            <option value={30}>{t(lang, "每 30 分钟", "Every 30 min")}</option>
            <option value={60}>{t(lang, "每 60 分钟", "Every 60 min")}</option>
          </select>
        </div>

        {isCodex ? (
          <div className="field-group">
            <label className="field-label">{t(lang, "激活模型 (low 推理)", "Model (low effort)")}</label>
            <select
              className="select-input"
              value={draft.model}
              onChange={(e) => setDraft((prev) => ({ ...prev, model: e.target.value }))}
            >
              {(codexCatalog?.models ?? []).map((m) => (
                <option key={m.slug} value={m.slug}>
                  {m.slug}
                  {m.slug === codexCatalog?.recommendedModel
                    ? t(lang, "（推荐·最省）", " (Recommended)")
                    : m.isLegacy
                      ? t(lang, "（Legacy）", " (Legacy)")
                      : ""}
                </option>
              ))}
              {!(codexCatalog?.models ?? []).some((m) => m.slug === draft.model) && (
                <option value={draft.model}>{draft.model}</option>
              )}
            </select>
          </div>
        ) : (
          <div className="field-group">
            <label className="field-label">{t(lang, "激活配额组", "Quota Groups")}</label>
            <div style={{ display: "flex", gap: 10, paddingTop: 8, fontSize: 12.5 }}>
              {(["gemini", "claude_gpt"] as AntigravityQuotaGroup[]).map((grp) => (
                <label key={grp} style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={draft.antigravityGroups.includes(grp)}
                    onChange={(e) => {
                      setDraft((prev) => {
                        const next = e.target.checked
                          ? Array.from(new Set([...prev.antigravityGroups, grp]))
                          : prev.antigravityGroups.filter((g) => g !== grp);
                        return { ...prev, antigravityGroups: next.length ? next : ["gemini"] };
                      });
                    }}
                  />
                  <span>{grp === "gemini" ? "Gemini" : "Claude / GPT"}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <div className="field-group">
          <label className="field-label">{t(lang, "生效时段", "Active Hours")}</label>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <select
              className="select-input"
              style={{ width: draft.activeHoursEnabled ? 110 : "100%" }}
              value={draft.activeHoursEnabled ? "custom" : "all"}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, activeHoursEnabled: e.target.value === "custom" }))
              }
            >
              <option value="all">{t(lang, "全天 24 小时", "All Day (24h)")}</option>
              <option value="custom">{t(lang, "限定时段", "Custom")}</option>
            </select>
            {draft.activeHoursEnabled && (
              <>
                <input
                  type="time"
                  className="text-input"
                  style={{ padding: "8px 6px", width: 96 }}
                  value={draft.activeStartTime}
                  onChange={(e) => setDraft((prev) => ({ ...prev, activeStartTime: e.target.value }))}
                />
                <span style={{ color: "var(--text-muted)" }}>-</span>
                <input
                  type="time"
                  className="text-input"
                  style={{ padding: "8px 6px", width: 96 }}
                  value={draft.activeEndTime}
                  onChange={(e) => setDraft((prev) => ({ ...prev, activeEndTime: e.target.value }))}
                />
              </>
            )}
          </div>
        </div>
      </div>

      <div className="auto-keepalive-footer">
        <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
          {isCodex ? (
            <label
              className="checkbox-row"
              style={{ padding: 0 }}
              title={t(
                lang,
                "默认模板在 gpt-6-luna 上可命中 ~82% 共享前缀缓存（更省）；勾选精简模板可将原始输入从 ~14.3k 降到 ~9.9k tokens，但不命中默认前缀缓存。",
                "Default template hits ~82% shared prefix cache on gpt-6-luna; compact template shrinks raw input from ~14.3k to ~9.9k tokens without default prefix cache."
              )}
            >
              <input
                type="checkbox"
                checked={draft.compactSystemPrompt}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, compactSystemPrompt: e.target.checked }))
                }
              />
              <span>{t(lang, "精简系统模板（省原始输入 · 失败自动回退）", "Compact prompt (auto-fallback)")}</span>
            </label>
          ) : (
            <label className="checkbox-row" style={{ padding: 0 }}>
              <input
                type="checkbox"
                checked={draft.autoCleanSession}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, autoCleanSession: e.target.checked }))
                }
              />
              <span>{t(lang, "自动清理临时会话", "Auto-clean temp session")}</span>
            </label>
          )}
          <label className="checkbox-row" style={{ padding: 0 }}>
            <input
              type="checkbox"
              checked={draft.wakeToRun}
              onChange={(e) => setDraft((prev) => ({ ...prev, wakeToRun: e.target.checked }))}
            />
            <span>{t(lang, "唤醒睡眠电脑 (WakeToRun)", "Wake sleeping PC")}</span>
          </label>
        </div>

        <div className="btn-group">
          {config.enabled && config.schedulerState !== "scheduled" && (
            <button
              className="btn"
              style={{ padding: "6px 12px", fontSize: 12.5 }}
              disabled={syncingSchedule}
              onClick={() => void onRetrySchedule()}
            >
              <ShieldCheck size={13} />
              <span>
                {syncingSchedule
                  ? t(lang, "注册中...", "Registering...")
                  : t(lang, "注册后台任务", "Register Task")}
              </span>
            </button>
          )}
          <button
            className={`btn ${dirty ? "btn-primary" : ""}`}
            style={{ padding: "6px 12px", fontSize: 12.5 }}
            disabled={!dirty || saving}
            onClick={async () => {
              setSaving(true);
              try {
                await onSaveSettings(draft);
              } finally {
                setSaving(false);
              }
            }}
          >
            <Save size={13} />
            <span>{saving ? t(lang, "保存中...", "Saving...") : t(lang, "保存设置", "Save")}</span>
          </button>
        </div>
      </div>

      <div className="auto-keepalive-status">
        <span>{config.schedulerMessage || t(lang, "开启后将自动注册 Windows 后台巡检任务。", "Registers a background Windows scheduled task when enabled.")}</span>
        {config.lastSweepAt && (
          <span>
            {t(lang, "上次巡检", "Last sweep")}: {formatShortTime(config.lastSweepAt, lang)}
            {config.lastSweepSummary ? ` · ${config.lastSweepSummary}` : ""}
          </span>
        )}
      </div>
    </div>
  );
};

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
  const [sweepingEngine, setSweepingEngine] = useState<EngineType | null>(null);
  const [syncingSchedule, setSyncingSchedule] = useState(false);

  const [engineTab, setEngineTab] = useState<"all" | EngineType>("all");
  const [codexCatalog, setCodexCatalog] = useState<CodexModelsCatalogResult | null>(null);
  const [prewarmState, setPrewarmState] = useState<PrewarmConfigState | null>(null);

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

  // Passive background refresh every 60s (0 quota cost) while panel is open
  useEffect(() => {
    const timer = setInterval(() => {
      void Promise.all([
        window.multiLauncher.getAllQuotas(),
        window.multiLauncher.getPrewarmState()
      ])
        .then(([nextQuotas, nextState]) => {
          setQuotas(nextQuotas);
          setPrewarmState(nextState);
        })
        .catch(() => undefined);
    }, 60_000);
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

  async function handleToggleAutoPrewarm(engine: EngineType, enabled: boolean) {
    try {
      const next = await window.multiLauncher.updateAutoPrewarmConfig({ engine, enabled });
      setPrewarmState(next);
      if (enabled) {
        onNotify(
          t(
            lang,
            `已开启 ${engine === "codex" ? "Codex" : "Antigravity"} 自动防停滞，正在立即巡检空闲 5h 账号...`,
            `Auto keep-alive enabled for ${engine}. Sweeping idle 5h accounts...`
          )
        );
        await handleSweepNow(engine);
      } else {
        onNotify(t(lang, "已关闭自动预热并移除后台计划任务", "Auto keep-alive disabled"));
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveAutoSettings(cfg: EngineAutoPrewarmConfig) {
    try {
      const next = await window.multiLauncher.updateAutoPrewarmConfig({
        engine: cfg.engine,
        enabled: cfg.enabled,
        intervalMinutes: cfg.intervalMinutes,
        activeHoursEnabled: cfg.activeHoursEnabled,
        activeStartTime: cfg.activeStartTime,
        activeEndTime: cfg.activeEndTime,
        wakeToRun: cfg.wakeToRun,
        model: cfg.model,
        reasoningEffort: cfg.reasoningEffort,
        compactSystemPrompt: cfg.compactSystemPrompt,
        antigravityGroups: cfg.antigravityGroups,
        antigravityModels: cfg.antigravityModels,
        autoCleanSession: cfg.autoCleanSession
      });
      setPrewarmState(next);
      onNotify(
        next.autoPrewarm[cfg.engine].schedulerMessage ||
          t(lang, "自动预热配置已保存并同步计划任务", "Settings saved & synced")
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRetrySchedule() {
    setSyncingSchedule(true);
    try {
      const next = await window.multiLauncher.syncPrewarmSchedules();
      setPrewarmState(next);
      const activeMsg =
        engineTab === "antigravity"
          ? next.autoPrewarm.antigravity.schedulerMessage
          : next.autoPrewarm.codex.schedulerMessage || next.autoPrewarm.antigravity.schedulerMessage;
      onNotify(activeMsg || t(lang, "后台计划任务同步完成", "Background schedules synced"));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingSchedule(false);
    }
  }

  async function handleSweepNow(engine: EngineType) {
    setSweepingEngine(engine);
    try {
      const res = await window.multiLauncher.runAutoPrewarmSweepNow(engine);
      setPrewarmState(res.state);
      setQuotas(res.quotas);
      const sent = res.runs.filter((r) => r.outcome === "sent").length;
      const failed = res.runs.filter((r) => r.outcome === "failed").length;
      if (sent > 0 || failed > 0) {
        onNotify(
          t(
            lang,
            `巡检完成：自动激活 ${sent} 个空闲账号${failed > 0 ? ` · 失败 ${failed}` : ""}`,
            `Sweep complete: activated ${sent}${failed > 0 ? ` · failed ${failed}` : ""}`
          )
        );
      } else {
        onNotify(
          t(
            lang,
            "巡检完成：当前没有停滞的 5h 窗口账号，无需预热",
            "Sweep complete: all eligible 5h windows are already active"
          )
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setSweepingEngine(null);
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

  const filteredRuns = useMemo(() => {
    const allRuns = prewarmState?.runs ?? [];
    return engineTab === "all" ? allRuns : allRuns.filter((r) => r.engine === engineTab);
  }, [prewarmState, engineTab]);

  const activeFiveHourCount = filteredQuotas.filter((q) => q.hasActiveFiveHourWindow).length;
  const idlePrewarmableCount = filteredQuotas.filter(
    (q) => q.supportsFiveHourPrewarm && !q.hasActiveFiveHourWindow
  ).length;
  const hasAntigravityProfiles = activeProfiles.some((p) => p.engine === "antigravity");

  const autoKeepAliveActiveText = useMemo(() => {
    if (!prewarmState) return "-";
    if (engineTab === "codex") {
      return prewarmState.autoPrewarm.codex.enabled
        ? t(lang, `已开启 (${prewarmState.autoPrewarm.codex.intervalMinutes}m)`, `On (${prewarmState.autoPrewarm.codex.intervalMinutes}m)`)
        : t(lang, "已关闭", "Off");
    }
    if (engineTab === "antigravity") {
      return prewarmState.autoPrewarm.antigravity.enabled
        ? t(lang, `已开启 (${prewarmState.autoPrewarm.antigravity.intervalMinutes}m)`, `On (${prewarmState.autoPrewarm.antigravity.intervalMinutes}m)`)
        : t(lang, "已关闭", "Off");
    }
    const onList: string[] = [];
    if (prewarmState.autoPrewarm.codex.enabled) onList.push("Codex");
    if (prewarmState.autoPrewarm.antigravity.enabled) onList.push("AGY");
    return onList.length ? onList.join(" + ") : t(lang, "未开启", "Off");
  }, [prewarmState, engineTab, lang]);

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
                    : t(lang, "停滞·未激活", "Idle")}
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

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">
            {t(lang, "额度看护与自动预热", "Quota Guard & Auto Keep-Alive")}
          </h1>
          <p className="page-subtitle">
            {t(
              lang,
              "常驻双引擎实时剩余额度看护（0 消耗查询）；一键开启自动预热，防止 5h 窗口停滞不走。",
              "Always-on remaining quota dashboard with one-switch automatic 5h window keep-alive."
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
          <div className="stat-label">{t(lang, "监控账号", "Monitored")}</div>
          <div className="stat-value">{scopedProfiles.length}</div>
        </div>
        <div className="stat-box">
          <div className="stat-label">{t(lang, "活跃 5h 窗口", "Active 5h")}</div>
          <div className="stat-value" style={{ color: "var(--codex-color)" }}>
            {activeFiveHourCount}
          </div>
        </div>
        <div className="stat-box">
          <div className="stat-label">{t(lang, "停滞（待激活 5h）", "Stalled 5h")}</div>
          <div
            className="stat-value"
            style={{ color: idlePrewarmableCount > 0 ? "var(--warning)" : "var(--success)" }}
          >
            {idlePrewarmableCount}
          </div>
        </div>
        <div className="stat-box">
          <div className="stat-label">{t(lang, "自动防停滞", "Auto Keep-Alive")}</div>
          <div className="stat-value" style={{ fontSize: 18, marginTop: 12, color: "var(--accent)" }}>
            {autoKeepAliveActiveText}
          </div>
        </div>
      </div>

      {/* Section 1: Always-on Live Quota Guard Dashboard (no per-card prewarm buttons) */}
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
                ? t(lang, "通过 codex app-server 零消耗实时拉取，进度条随消耗递减。", "Zero-cost live reads via codex app-server.")
                : engineTab === "antigravity"
                  ? t(lang, "通过官方 agy usage --json 零消耗实时拉取，按 Gemini / Claude 分组显示。", "Zero-cost live reads via agy usage --json.")
                  : t(lang, "进度条展示剩余可用比例（随消耗递减）；0 消耗实时拉取。", "Bars drain as quota is consumed via zero-cost live reads.")}
            </p>
          </div>
        </div>

        {hasAntigravityProfiles && !envReport?.agyCliPath && engineTab !== "codex" && (
          <div className="banner-card" style={{ marginTop: 14, marginBottom: 14 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <Sparkles size={17} color="var(--agy-color)" />
              <div style={{ fontSize: 12.5 }}>
                <strong>
                  {t(lang, "未检测到官方 Antigravity CLI (agy)", "Antigravity CLI (agy) not detected")}
                </strong>
                <span style={{ color: "var(--text-secondary)", marginLeft: 8 }}>
                  {t(
                    lang,
                    "安装 agy CLI 后即可在此零消耗实时查看 Antigravity 的 Gemini / Claude 分组剩余额度。",
                    "Install agy CLI to unlock live Gemini/Claude group quotas."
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
                    <button
                      className="icon-btn"
                      title={t(lang, "刷新该账号额度 (0消耗)", "Refresh quota")}
                      disabled={refreshingProfileId === q.profileId}
                      onClick={() => void handleRefreshSingle(q.profileId)}
                    >
                      <RefreshCw
                        size={13}
                        className={refreshingProfileId === q.profileId ? "spin" : ""}
                      />
                    </button>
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

      {/* Section 2: Automatic 5h Keep-Alive (strictly scoped to selected engine tab) */}
      {prewarmState && (
        <div className="surface-card">
          <div className="quota-section-head" style={{ marginBottom: 14 }}>
            <div>
              <h2 className="surface-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <ShieldCheck size={18} color="var(--codex-color)" />
                <span>{t(lang, "自动预热（防 5h 窗口停滞）", "Auto Keep-Alive (Prevent 5h Stalls)")}</span>
              </h2>
              <p className="surface-desc" style={{ marginBottom: 0 }}>
                {t(
                  lang,
                  "无需为单个账号建规则：开启后由 Windows 计划任务周期巡检（关闭管理器也能运行），自动唤醒所有停滞的 5h 账号。",
                  "No per-account rules needed: periodic Windows scheduled sweeps automatically activate any stalled 5h window."
                )}
              </p>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {(engineTab === "all" || engineTab === "codex") && (
              <EngineAutoKeepAliveCard
                lang={lang}
                engine="codex"
                config={prewarmState.autoPrewarm.codex}
                codexCatalog={codexCatalog}
                sweeping={sweepingEngine === "codex"}
                syncingSchedule={syncingSchedule}
                onToggleEnabled={handleToggleAutoPrewarm}
                onSaveSettings={handleSaveAutoSettings}
                onSweepNow={handleSweepNow}
                onRetrySchedule={handleRetrySchedule}
              />
            )}

            {(engineTab === "all" || engineTab === "antigravity") && (
              <EngineAutoKeepAliveCard
                lang={lang}
                engine="antigravity"
                config={prewarmState.autoPrewarm.antigravity}
                codexCatalog={codexCatalog}
                sweeping={sweepingEngine === "antigravity"}
                syncingSchedule={syncingSchedule}
                onToggleEnabled={handleToggleAutoPrewarm}
                onSaveSettings={handleSaveAutoSettings}
                onSweepNow={handleSweepNow}
                onRetrySchedule={handleRetrySchedule}
              />
            )}
          </div>
        </div>
      )}

      {/* Section 3: Recent Automatic Activation History (only when non-empty) */}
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
              {t(lang, "最近自动激活记录", "Recent Auto-Activation History")}
            </h2>
            <span className="count-pill">{filteredRuns.length}</span>
          </div>

          <div className="prewarm-runs-list">
            {filteredRuns.slice(0, 15).map((run) => {
              const badgeType =
                run.outcome === "sent"
                  ? "pass"
                  : run.outcome === "failed"
                    ? "fail"
                    : "warn";
              const outcomeText =
                run.outcome === "sent"
                  ? t(lang, "已自动激活", "Activated")
                  : run.outcome === "failed"
                    ? t(lang, "失败", "Failed")
                    : t(lang, "已跳过", "Skipped");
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
    </div>
  );
};
