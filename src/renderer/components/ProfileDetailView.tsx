import { CODEX_EFFORTS } from "../../shared/types";
import React, { useEffect, useState } from "react";
import {
  ArchiveRestore,
  ExternalLink,
  FolderOpen,
  HardDrive,
  History,
  Play,
  RefreshCw,
  Save,
  Share2,
  Square,
  Trash2,
  Zap
} from "lucide-react";
import type {
  AccountIdentitySummary,
  AppInfo,
  ConfigBackupItem,
  LanguageCode,
  ProfileAuthMode,
  ProfileConversationStats,
  ProfileRecord,
  ProfileSyncInspection,
  ProviderTestResult,
  ReasoningEffort,
  RuntimeStatusItem,
  SyncSourceCandidate
} from "@shared/types";
import {
  getEnginePrefix,
  getProfileAvatarLabel,
  normalizeProfileName,
  sortProfiles
} from "@shared/profile-utils";
import { AUTH_MODE_LABELS, COLOR_PALETTE, t } from "../i18n";

interface ProfileDetailViewProps {
  lang: LanguageCode;
  profile: ProfileRecord;
  allProfiles: ProfileRecord[];
  appInfo: AppInfo | null;
  runtime?: RuntimeStatusItem;
  wslDistros: string[];
  onLaunch: (id: string) => void;
  onStop: (id: string) => void;
  onUpdated: () => void;
  onDeleted: () => void;
  onNotify: (msg: string) => void;
}

export const ProfileDetailView: React.FC<ProfileDetailViewProps> = ({
  lang,
  profile,
  allProfiles,
  appInfo,
  runtime,
  wslDistros,
  onLaunch,
  onStop,
  onUpdated,
  onDeleted,
  onNotify
}) => {
  const [tab, setTab] = useState<"auth" | "paths" | "logs" | "danger">("auth");

  const [name, setName] = useState(profile.name);
  const [authMode, setAuthMode] = useState<ProfileAuthMode>(profile.auth.mode);
  const [providerName, setProviderName] = useState(profile.provider.displayName);
  const [baseUrl, setBaseUrl] = useState(profile.provider.baseUrl ?? "");
  const [model, setModel] = useState(profile.provider.model);
  const [apiKey, setApiKey] = useState("");
  const [proxyUrl, setProxyUrl] = useState(profile.provider.proxyUrl ?? "");
  const [wslDistro, setWslDistro] = useState(profile.provider.wslDistro ?? "");
  const [gcpProject, setGcpProject] = useState(profile.provider.googleCloudProject ?? "");
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    profile.provider.reasoningEffort ?? "medium"
  );
  const [appPath, setAppPath] = useState(profile.paths.appPath);
  const [iconColor, setIconColor] = useState(profile.appearance.iconBackgroundColor);

  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [modelsList, setModelsList] = useState<string[]>([]);

  const [syncSource, setSyncSource] = useState<string>("default");
  const [syncConfig, setSyncConfig] = useState<boolean>(false);
  const [syncConv, setSyncConv] = useState<boolean>(true);
  const [syncMode, setSyncMode] = useState<"merge" | "replace">("merge");
  const [allowCrossAccount, setAllowCrossAccount] = useState<boolean>(false);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [useDefaultHome, setUseDefaultHome] = useState<boolean>(Boolean(profile.useDefaultHome));
  const [autoSyncFrom, setAutoSyncFrom] = useState<string>(profile.autoSyncConversationsFrom ?? "");
  const [profileStats, setProfileStats] = useState<ProfileConversationStats | null>(null);
  const [syncInspection, setSyncInspection] = useState<ProfileSyncInspection | null>(null);

  const [backups, setBackups] = useState<ConfigBackupItem[]>([]);
  const [launchLog, setLaunchLog] = useState<string>("");
  const [migrating, setMigrating] = useState<boolean>(false);

  const preferredStorageRoot =
    profile.engine === "antigravity"
      ? appInfo?.antigravityProfileRoot
      : appInfo?.codexProfileRoot;

  const isOutsidePreferredRoot = Boolean(
    !profile.useDefaultHome &&
      preferredStorageRoot &&
      (!profile.paths.profileHome
        .toLowerCase()
        .startsWith(preferredStorageRoot.toLowerCase()) ||
        !profile.paths.userDataDir
          .toLowerCase()
          .startsWith(preferredStorageRoot.toLowerCase()))
  );

  useEffect(() => {
    setName(profile.name);
    setAuthMode(profile.auth.mode);
    setProviderName(profile.provider.displayName);
    setBaseUrl(profile.provider.baseUrl ?? "");
    setModel(profile.provider.model);
    setApiKey("");
    setProxyUrl(profile.provider.proxyUrl ?? "");
    setWslDistro(profile.provider.wslDistro ?? "");
    setGcpProject(profile.provider.googleCloudProject ?? "");
    setReasoningEffort(profile.provider.reasoningEffort ?? "medium");
    setAppPath(profile.paths.appPath);
    setIconColor(profile.appearance.iconBackgroundColor);
    setUseDefaultHome(Boolean(profile.useDefaultHome));
    setAutoSyncFrom(profile.autoSyncConversationsFrom ?? "");
    setAllowCrossAccount(false);
    setSyncInspection(null);
    setTestResult(null);
  }, [profile.id, profile.timestamps.updatedAt]);

  async function loadProfileStats() {
    const [statsRes, inspectionRes] = await Promise.allSettled([
      window.multiLauncher.getProfileStats(profile.id),
      window.multiLauncher.getProfileSyncInspection(profile.id)
    ]);
    setProfileStats(statsRes.status === "fulfilled" ? statsRes.value : null);
    setSyncInspection(inspectionRes.status === "fulfilled" ? inspectionRes.value : null);
  }

  useEffect(() => {
    const validSources = syncInspection?.profileId === profile.id ? syncInspection.sources : null;
    if (validSources) {
      if (validSources.length === 0) {
        setSyncSource("");
        return;
      }
      if (!validSources.some((s) => s.id === syncSource)) {
        const preferred = validSources.find((s) => s.syncAllowedByDefault) ?? validSources[0];
        setSyncSource(preferred.id);
        setAllowCrossAccount(false);
      }
      return;
    }

    const sameEnginePeerIds = new Set(
      allProfiles
        .filter((p) => p.engine === profile.engine && p.id !== profile.id && p.status === "active")
        .map((p) => p.id)
    );
    const defaultAllowed = !(profile.engine === "antigravity" && profile.useDefaultHome);
    const isCurrentValid =
      (syncSource === "default" && defaultAllowed) || sameEnginePeerIds.has(syncSource);

    if (!isCurrentValid) {
      if (defaultAllowed) {
        setSyncSource("default");
      } else {
        const firstPeer = Array.from(sameEnginePeerIds)[0] ?? "";
        setSyncSource(firstPeer);
      }
      setAllowCrossAccount(false);
    }
  }, [profile.id, profile.engine, profile.useDefaultHome, allProfiles, syncInspection, syncSource]);

  useEffect(() => {
    setAllowCrossAccount(false);
  }, [profile.id, syncSource, syncConv]);

  useEffect(() => {
    if (tab === "logs") {
      void loadBackupsAndLogs();
    } else if (tab === "paths") {
      void loadProfileStats();
    }
  }, [tab, profile.id, profile.timestamps.updatedAt]);

  async function loadBackupsAndLogs() {
    const [b, log] = await Promise.all([
      window.multiLauncher.listConfigBackups(profile.id),
      window.multiLauncher.readProfileLaunchLog(profile.id)
    ]);
    setBackups(b);
    setLaunchLog(log);
  }

  const isRunning = runtime?.status === "running";
  const needsApiKey = authMode !== "google_account" && authMode !== "chatgpt_account";
  const needsBaseUrl = authMode === "custom_gateway" || authMode === "third_party_responses";

  const peerProfiles = sortProfiles(
    allProfiles.filter(
      (p) => p.engine === profile.engine && p.id !== profile.id && p.status === "active"
    )
  );
  const inspectedSources: SyncSourceCandidate[] =
    syncInspection?.profileId === profile.id ? syncInspection.sources : [];
  const selectedSourceCandidate =
    inspectedSources.find((s) => s.id === syncSource) ?? null;
  const requiresCrossAccountConfirm = Boolean(
    syncConv && selectedSourceCandidate && !selectedSourceCandidate.syncAllowedByDefault
  );

  function formatAccountText(account?: AccountIdentitySummary | null): string {
    if (!account) return t(lang, "检测中...", "Detecting...");
    if (account.email) return account.email;
    if (account.label) return account.label;
    if (account.accountId) return account.accountId.slice(0, 12);
    if (account.authKind === "api_key") return "API Key";
    return t(lang, "未检测到已登录账号", "Not signed in");
  }

  function formatSourceOptionLabel(source: SyncSourceCandidate): string {
    const accountText = formatAccountText(source.account);
    const matchTag =
      source.accountMatch === "same"
        ? t(lang, "同账号", "Same account")
        : source.accountMatch === "mismatch"
          ? t(lang, "不同账号·默认拦截", "Different account · Blocked")
          : source.accountMatch === "source_unassigned"
            ? t(lang, "未知账号·默认拦截", "Unknown account · Blocked")
            : source.accountMatch === "target_unassigned"
              ? t(lang, "目标未登录", "Target unsigned")
              : t(lang, "无账号信息", "No account");
    return `${source.name} · ${accountText} [${matchTag} · ${source.conversationCount} ${t(lang, "条", "chats")}]`;
  }

  const expectedPrefix = getEnginePrefix(profile.engine);
  const normalizedNamePreview = normalizeProfileName(name, profile.engine);

  async function handleSave() {
    setSaving(true);
    try {
      const res = await window.multiLauncher.updateProfile({
        profileId: profile.id,
        name: normalizedNamePreview || name,
        appPath,
        authMode,
        provider: {
          displayName: providerName,
          baseUrl: baseUrl || undefined,
          model,
          apiKey: apiKey.trim() || undefined,
          proxyUrl: proxyUrl || undefined,
          reasoningEffort,
          wslDistro: wslDistro || undefined,
          googleCloudProject: gcpProject || undefined
        },
        appearance: {
          iconBackgroundColor: iconColor
        }
      });
      setName(res.profile.name);
      setApiKey("");
      onUpdated();
      onNotify(t(lang, "配置已保存并更新启动器", "Profile saved"));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    const res = await window.multiLauncher.testProfileProvider({
      profileId: profile.id,
      baseUrl: baseUrl || undefined,
      apiKey: apiKey.trim() || undefined,
      model
    });
    setTestResult(res);
  }

  async function handleFetchModels() {
    const res = await window.multiLauncher.listProfileProviderModels({
      profileId: profile.id,
      baseUrl: baseUrl || undefined,
      apiKey: apiKey.trim() || undefined
    });
    setModelsList(res.models);
    onNotify(res.summary);
  }

  async function handleSaveSyncPolicy(
    nextUseDefaultHome: boolean,
    nextAutoSyncFrom: string
  ) {
    setSaving(true);
    try {
      await window.multiLauncher.updateProfile({
        profileId: profile.id,
        useDefaultHome: nextUseDefaultHome,
        autoSyncConversationsFrom: nextUseDefaultHome ? "" : nextAutoSyncFrom,
        provider: {
          displayName: profile.provider.displayName,
          baseUrl: profile.provider.baseUrl,
          model: profile.provider.model,
          proxyUrl: profile.provider.proxyUrl,
          reasoningEffort: profile.provider.reasoningEffort,
          wslDistro: profile.provider.wslDistro,
          googleCloudProject: profile.provider.googleCloudProject
        }
      });
      setUseDefaultHome(nextUseDefaultHome);
      setAutoSyncFrom(nextUseDefaultHome ? "" : nextAutoSyncFrom);
      onUpdated();
      await loadProfileStats();
      onNotify(
        nextUseDefaultHome
          ? t(
              lang,
              "已关联本机默认 Antigravity 主窗口：聊天记录与登录态将实时共享",
              "Bound to native default Antigravity window"
            )
          : t(lang, "同步策略已保存", "Sync policy saved")
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleSyncNow() {
    if (!syncSource) {
      onNotify(t(lang, "当前没有可用的同引擎同步来源", "No compatible sync source available"));
      return;
    }
    setSyncing(true);
    try {
      const res = await window.multiLauncher.syncProfileResources({
        profileId: profile.id,
        syncConfigAndSkills: syncConfig,
        syncConversations: syncConv,
        sourceType: syncSource === "default" ? "default" : "profile",
        sourceProfileId: syncSource === "default" ? undefined : syncSource,
        syncMode,
        allowCrossAccount: requiresCrossAccountConfirm ? allowCrossAccount : false
      });
      await loadProfileStats();
      setAllowCrossAccount(false);
      if (res.copiedItems.length > 0) {
        const convNote =
          typeof res.syncedConversations === "number"
            ? t(
                lang,
                `（已更新 ${res.syncedConversations} 条对话记录）`,
                ` (${res.syncedConversations} conversations updated)`
              )
            : "";
        const filteredNote =
          typeof res.skippedForeignConversations === "number" &&
          res.skippedForeignConversations > 0
            ? t(
                lang,
                `；已自动过滤 ${res.skippedForeignConversations} 条异账号历史记录`,
                `; filtered ${res.skippedForeignConversations} foreign-account chats`
              )
            : "";
        onNotify(
          `${t(lang, "同步完成：", "Synced: ")}${res.copiedItems.join(", ")}${convNote}${filteredNote}`
        );
      } else {
        const filteredOnlyNote =
          typeof res.skippedForeignConversations === "number" &&
          res.skippedForeignConversations > 0
            ? t(
                lang,
                `未发现可同步的同账号新记录（已自动跳过 ${res.skippedForeignConversations} 条其他账号会话）`,
                `No same-account chats to sync (skipped ${res.skippedForeignConversations} foreign-account chats)`
              )
            : t(
                lang,
                "所有同账号对话记录已是最新状态，无需重复拷贝",
                "Already up to date; no new files to copy"
              );
        onNotify(filteredOnlyNote);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div>
      <div className="page-header">
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: 14,
              backgroundColor: profile.appearance.iconBackgroundColor,
              color: "#ffffff",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 800,
              fontSize: 20,
              boxShadow: "var(--shadow-md)"
            }}
          >
            {getProfileAvatarLabel(profile)}
          </div>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <h1 className="page-title" style={{ fontSize: 23 }}>
                {profile.name}
              </h1>
              <span className={`engine-badge ${profile.engine}`}>
                {profile.engine === "antigravity"
                  ? profile.antigravityVariant === "antigravity_ide"
                    ? "Antigravity IDE"
                    : "Antigravity 2.0"
                  : "Codex Desktop"}
              </span>
              {profile.useDefaultHome && (
                <span className="status-chip pass">
                  {t(lang, "默认主窗口共享", "Native Default")}
                </span>
              )}
              {isRunning && (
                <span className="status-chip pass">
                  Running (PID {runtime?.pid ?? "-"})
                </span>
              )}
              {profile.status === "deleted" && (
                <span className="status-chip fail">{t(lang, "已移入回收站", "Removed")}</span>
              )}
            </div>
            <p className="page-subtitle">
              ID: <code>{profile.id}</code> · {AUTH_MODE_LABELS[lang][profile.auth.mode]}
            </p>
          </div>
        </div>

        <div className="btn-group">
          <button
            className="btn"
            onClick={async () => {
              const res = await window.multiLauncher.generateLauncher(profile.id);
              onUpdated();
              onNotify(`${t(lang, "快捷启动器已生成：", "Launcher updated: ")}${res.launcherPath}`);
            }}
          >
            <ExternalLink size={15} />
            <span>{t(lang, "生成桌面启动器", "Rebuild Shortcut")}</span>
          </button>

          {isRunning && (
            <button className="btn btn-danger" onClick={() => onStop(profile.id)}>
              <Square size={15} />
              <span>{t(lang, "停止实例", "Stop Instance")}</span>
            </button>
          )}

          {profile.status === "active" && (
            <button className="btn btn-primary" onClick={() => onLaunch(profile.id)}>
              <Play size={15} />
              <span>
                {isRunning
                  ? t(lang, "唤起窗口", "Focus Window")
                  : t(lang, "启动独立窗口", "Launch Window")}
              </span>
            </button>
          )}
        </div>
      </div>

      <div className="detail-tabs">
        <button
          className={`detail-tab ${tab === "auth" ? "active" : ""}`}
          onClick={() => setTab("auth")}
        >
          {t(lang, "连接与认证", "Auth & Gateway")}
        </button>
        <button
          className={`detail-tab ${tab === "paths" ? "active" : ""}`}
          onClick={() => setTab("paths")}
        >
          {t(lang, "隔离目录与数据同步", "Isolation & Sync")}
        </button>
        <button
          className={`detail-tab ${tab === "logs" ? "active" : ""}`}
          onClick={() => setTab("logs")}
        >
          {t(lang, "配置备份与启动日志", "Backups & Logs")}
        </button>
        <button
          className={`detail-tab ${tab === "danger" ? "active" : ""}`}
          onClick={() => setTab("danger")}
        >
          {t(lang, "移除与销毁", "Danger Zone")}
        </button>
      </div>

      {tab === "auth" && (
        <div className="surface-card">
          <div className="form-grid">
            <div className="form-row-2">
              <div className="field-group">
                <label className="field-label">{t(lang, "配置名称", "Profile Name")}</label>
                <input
                  className="text-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <div className="field-hint">
                  {name.trim() && normalizedNamePreview !== name.trim()
                    ? t(
                        lang,
                        `保存后将自动规范为：${normalizedNamePreview}`,
                        `Will be normalized to: ${normalizedNamePreview}`
                      )
                    : t(
                        lang,
                        `${profile.engine === "antigravity" ? "Antigravity" : "Codex"} 配置自动保持 ${expectedPrefix} 前缀`,
                        `${profile.engine === "antigravity" ? "Antigravity" : "Codex"} profiles automatically keep the ${expectedPrefix} prefix`
                      )}
                </div>
              </div>
              <div className="field-group">
                <label className="field-label">{t(lang, "标识颜色", "Color")}</label>
                <div className="swatch-row" style={{ paddingTop: 6 }}>
                  {COLOR_PALETTE.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`color-swatch ${iconColor === c ? "selected" : ""}`}
                      style={{ backgroundColor: c }}
                      onClick={() => setIconColor(c)}
                    />
                  ))}
                </div>
              </div>
            </div>

            <div className="form-row-2">
              <div className="field-group">
                <label className="field-label">{t(lang, "认证模式", "Auth Mode")}</label>
                <select
                  className="select-input"
                  value={authMode}
                  onChange={(e) => setAuthMode(e.target.value as ProfileAuthMode)}
                >
                  {profile.engine === "antigravity" ? (
                    <>
                      <option value="google_account">
                        {AUTH_MODE_LABELS[lang].google_account}
                      </option>
                      <option value="gemini_api_key">
                        {AUTH_MODE_LABELS[lang].gemini_api_key}
                      </option>
                      <option value="custom_gateway">
                        {AUTH_MODE_LABELS[lang].custom_gateway}
                      </option>
                    </>
                  ) : (
                    <>
                      <option value="chatgpt_account">
                        {AUTH_MODE_LABELS[lang].chatgpt_account}
                      </option>
                      <option value="official_openai">
                        {AUTH_MODE_LABELS[lang].official_openai}
                      </option>
                      <option value="third_party_responses">
                        {AUTH_MODE_LABELS[lang].third_party_responses}
                      </option>
                    </>
                  )}
                </select>
              </div>

              <div className="field-group">
                <label className="field-label">{t(lang, "默认模型", "Model")}</label>
                <div className="input-with-btn">
                  <input
                    className="text-input"
                    list="detail-models-list"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                  />
                  <datalist id="detail-models-list">
                    {modelsList.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                  <button type="button" className="btn" onClick={handleFetchModels}>
                    <RefreshCw size={14} />
                  </button>
                </div>
              </div>
            </div>

            {needsBaseUrl && (
              <div className="field-group">
                <label className="field-label">Base URL</label>
                <input
                  className="text-input"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </div>
            )}

            {needsApiKey && (
              <div className="field-group">
                <label className="field-label">
                  {t(
                    lang,
                    "更新 API Key (留空保持已加密保存的密钥不变)",
                    "Update API Key (Leave blank to keep saved encrypted key)"
                  )}
                </label>
                <input
                  type="password"
                  className="text-input"
                  placeholder="••••••••••••••••"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </div>
            )}

            <div className="form-row-2">
              <div className="field-group">
                <label className="field-label">
                  {t(lang, "HTTP/HTTPS 代理地址", "Proxy URL")}
                </label>
                <input
                  className="text-input"
                  placeholder="http://127.0.0.1:7890"
                  value={proxyUrl}
                  onChange={(e) => setProxyUrl(e.target.value)}
                />
              </div>

              {profile.engine === "antigravity" ? (
                <div className="field-group">
                  <label className="field-label">WSL Distro</label>
                  <input
                    className="text-input"
                    list="detail-wsl-list"
                    value={wslDistro}
                    onChange={(e) => setWslDistro(e.target.value)}
                  />
                  <datalist id="detail-wsl-list">
                    {wslDistros.map((d) => (
                      <option key={d} value={d} />
                    ))}
                  </datalist>
                </div>
              ) : (
                <div className="field-group">
                  <label className="field-label">Reasoning Effort</label>
                  <select
                    className="select-input"
                    value={reasoningEffort}
                    onChange={(e) => setReasoningEffort(e.target.value as ReasoningEffort)}
                  >
                    {CODEX_EFFORTS.map((effort) => (
                      <option key={effort} value={effort}>
                        {effort === "xhigh" ? "Extra High" : effort[0].toUpperCase() + effort.slice(1)}
                      </option>
                    ))}
                  </select>
                  {reasoningEffort === "ultra" && (
                    <small>{t(lang, "Ultra 需要模型和账号支持。此设置仅指定默认值，不会解锁客户端选项。", "Ultra requires model and account support. This sets a default and does not unlock the desktop option.")}</small>
                  )}
                </div>
              )}
            </div>

            <div className="field-group">
              <label className="field-label">
                {t(lang, "客户端程序路径", "Client Executable Path")}
              </label>
              <div className="input-with-btn">
                <input
                  className="text-input"
                  value={appPath}
                  onChange={(e) => setAppPath(e.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    const picked = await window.multiLauncher.pickExecutablePath(profile.engine);
                    if (picked) setAppPath(picked);
                  }}
                >
                  <FolderOpen size={14} />
                </button>
              </div>
            </div>

            {testResult && (
              <div className="path-box">
                <div>
                  <strong>{testResult.summary}</strong>
                  <div className="field-hint">{testResult.details}</div>
                  {testResult.deviceLoginCommand && (
                    <label>
                      {t(lang, "在新的 PowerShell 窗口中运行以下两行", "Run both lines in a new PowerShell window")}
                      <textarea readOnly rows={5} value={testResult.deviceLoginCommand}
                        onFocus={(event) => event.currentTarget.select()} style={{ width: "100%" }} />
                    </label>
                  )}
                </div>
              </div>
            )}

            <div className="btn-group" style={{ justifyContent: "flex-end", marginTop: 6 }}>
              <button type="button" className="btn" onClick={handleTestConnection}>
                <Zap size={14} />
                <span>{t(lang, "测试连接", "Test Connection")}</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleSave}
                disabled={saving}
              >
                <Save size={14} />
                <span>{t(lang, "保存更改", "Save Changes")}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === "paths" && (
        <div>
          {isOutsidePreferredRoot && preferredStorageRoot && (
            <div className="banner-card">
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <HardDrive size={18} color="var(--agy-color)" />
                <div style={{ fontSize: 13 }}>
                  <strong>
                    {t(
                      lang,
                      "当前该配置的数据仍在原目录（例如 C 盘）",
                      "Profile data is currently outside target storage root"
                    )}
                  </strong>
                  <div style={{ color: "var(--text-secondary)", marginTop: 2 }}>
                    {t(
                      lang,
                      `在窗口关闭状态下可一键迁移全部会话与登录状态至 ${preferredStorageRoot}\\${profile.id} 并释放原盘空间。`,
                      `Migrate data to ${preferredStorageRoot}\\${profile.id} when stopped.`
                    )}
                  </div>
                </div>
              </div>
              <button
                className="btn btn-primary"
                disabled={migrating || isRunning}
                onClick={async () => {
                  setMigrating(true);
                  try {
                    const res = await window.multiLauncher.migrateProfileStorage(
                      profile.id,
                      preferredStorageRoot
                    );
                    onUpdated();
                    onNotify(
                      t(
                        lang,
                        `迁移完成：${res.targetDir}`,
                        `Migrated to ${res.targetDir}`
                      )
                    );
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : String(err));
                  } finally {
                    setMigrating(false);
                  }
                }}
              >
                {migrating
                  ? t(lang, "正在迁移数据...", "Migrating...")
                  : isRunning
                    ? t(lang, "请先停止实例再迁移", "Stop Instance First")
                    : t(lang, "一键迁移到目标盘", "Migrate Storage")}
              </button>
            </div>
          )}

          {profile.engine === "antigravity" && (
            <div className="surface-card">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  marginBottom: 8
                }}
              >
                <h3 className="surface-title" style={{ margin: 0 }}>
                  {t(lang, "Google 账号聊天记录同步模式", "Account Chat History Sync Mode")}
                </h3>
                {profileStats && (
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <span className="status-chip pass">
                      {t(
                        lang,
                        `当前配置会话：${profileStats.conversationCount} 条`,
                        `Profile Chats: ${profileStats.conversationCount}`
                      )}
                    </span>
                    <span className="count-pill">
                      {t(
                        lang,
                        `默认主窗口会话：${profileStats.defaultConversationCount} 条`,
                        `Default Window: ${profileStats.defaultConversationCount}`
                      )}
                    </span>
                  </div>
                )}
              </div>
              <p className="surface-desc">
                {t(
                  lang,
                  "Antigravity 聊天记录保存在本地磁盘目录中。主力 Google 账号建议开启下方「关联本机默认主窗口」实现零延迟实时共享；其余 Google 账号保持独立隔离，并可按需开启自动增量同步。",
                  "Antigravity stores conversations locally. Bind your primary Google account to the native default window for zero-copy live sharing, while keeping secondary accounts isolated."
                )}
              </p>

              <div className="form-grid">
                <label className="toggle-card" style={{ cursor: "pointer" }}>
                  <div>
                    <div style={{ fontWeight: 650, fontSize: 13.5 }}>
                      {t(
                        lang,
                        "关联本机默认 Antigravity 主窗口（主账号推荐 · 实时共享聊天记录）",
                        "Bind to Native Default Antigravity Window (Live Shared History)"
                      )}
                    </div>
                    <div className="field-hint">
                      {t(
                        lang,
                        "开启后，无论是直接点击桌面 Antigravity 还是在多开器中点击本配置，都共用本机 ~/.gemini 实时聊天记录与主账号登录态，不会分裂成两份记录。",
                        "Launching from desktop icon or Multi Launcher shares the exact same native ~/.gemini conversations and login state."
                      )}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={useDefaultHome}
                    disabled={saving}
                    onChange={(e) => void handleSaveSyncPolicy(e.target.checked, autoSyncFrom)}
                  />
                </label>

                {!useDefaultHome && (
                  <div className="field-group">
                    <label className="field-label">
                      {t(
                        lang,
                        "独立隔离模式 · 启动前自动增量合并历史对话",
                        "Isolated Mode · Auto-Merge Latest Conversations Before Launch"
                      )}
                    </label>
                    <select
                      className="select-input"
                      value={autoSyncFrom}
                      disabled={saving}
                      onChange={(e) => void handleSaveSyncPolicy(false, e.target.value)}
                    >
                      <option value="">
                        {t(
                          lang,
                          "关闭（每个账号完全独立保存自身聊天记录，推荐多账号隔离）",
                          "Off (Keep completely separate per-account history)"
                        )}
                      </option>
                      {inspectedSources.length > 0 ? (
                        inspectedSources.map((src) => (
                          <option
                            key={src.id}
                            value={src.id}
                            disabled={!src.syncAllowedByDefault && autoSyncFrom !== src.id}
                          >
                            {src.id === "default"
                              ? t(
                                  lang,
                                  `每次启动前，自动从本机默认 Antigravity 同步 · ${formatAccountText(src.account)}${src.syncAllowedByDefault ? "" : "（账号不匹配·已禁用）"}`,
                                  `Auto-sync from Default Antigravity · ${formatAccountText(src.account)}${src.syncAllowedByDefault ? "" : " (Account mismatch)"}`
                                )
                              : t(
                                  lang,
                                  `每次启动前，自动从「${src.name}」同步 · ${formatAccountText(src.account)}${src.syncAllowedByDefault ? "" : "（账号不匹配·已禁用）"}`,
                                  `Auto-sync from "${src.name}" · ${formatAccountText(src.account)}${src.syncAllowedByDefault ? "" : " (Account mismatch)"}`
                                )}
                          </option>
                        ))
                      ) : (
                        <>
                          <option value="default">
                            {t(
                              lang,
                              "每次启动前，自动从本机默认 Antigravity 主窗口增量同步最新聊天记录",
                              "Auto-sync latest conversations from Default Antigravity before launch"
                            )}
                          </option>
                          {peerProfiles.map((p) => (
                            <option key={p.id} value={p.id}>
                              {t(
                                lang,
                                `每次启动前，自动从「${p.name}」增量同步聊天记录`,
                                `Auto-sync from "${p.name}" before launch`
                              )}
                            </option>
                          ))}
                        </>
                      )}
                    </select>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="surface-card">
            <h3 className="surface-title">
              {profile.useDefaultHome
                ? t(lang, "当前关联的本机默认主窗口目录", "Bound Native Default Directories")
                : t(lang, "物理隔离目录与凭据域", "Isolated Directories & Scopes")}
            </h3>
            <p className="surface-desc">
              {profile.useDefaultHome
                ? t(
                    lang,
                    "当前配置已直接绑定到本机原生 Antigravity 数据目录，与直接点击桌面 Antigravity 图标打开的窗口完全互通。",
                    "Directly bound to native Antigravity directories and shared in real time with desktop launches."
                  )
                : t(
                    lang,
                    "每个配置拥有完全独立的应用数据锁与凭据作用域，确保多窗口同时在线不串号。",
                    "Each profile uses dedicated directories and OS keyring scopes."
                  )}
            </p>
            <div className="form-grid">
              <div className="path-box">
                <div>
                  <div style={{ fontWeight: 650 }}>
                    {profile.useDefaultHome
                      ? t(lang, "本机默认 Antigravity 数据目录 (实时共享)", "Native Default Antigravity Data Dir")
                      : profile.engine === "antigravity"
                        ? "Profile Home (.gemini 宿主目录)"
                        : "CODEX_HOME"}
                  </div>
                  <div className="mono-text">
                    {profile.useDefaultHome && profileStats
                      ? profileStats.effectiveDataDir
                      : profile.paths.profileHome}
                  </div>
                </div>
                <button
                  className="btn"
                  onClick={() =>
                    window.multiLauncher.revealPath(
                      profile.useDefaultHome && profileStats
                        ? profileStats.effectiveDataDir
                        : profile.paths.profileHome
                    )
                  }
                >
                  <FolderOpen size={14} />
                  <span>{t(lang, "打开", "Open")}</span>
                </button>
              </div>

              {!profile.useDefaultHome && (
                <div className="path-box">
                  <div>
                    <div style={{ fontWeight: 650 }}>Chromium / Electron --user-data-dir</div>
                    <div className="mono-text">{profile.paths.userDataDir}</div>
                  </div>
                  <button
                    className="btn"
                    onClick={() => window.multiLauncher.revealPath(profile.paths.userDataDir)}
                  >
                    <FolderOpen size={14} />
                    <span>{t(lang, "打开", "Open")}</span>
                  </button>
                </div>
              )}

              <div className="path-box">
                <div>
                  <div style={{ fontWeight: 650 }}>
                    {t(lang, "桌面快捷启动器", "Desktop Shortcut Launcher")}
                  </div>
                  <div className="mono-text">{profile.paths.launcherPath}</div>
                </div>
                <button
                  className="btn"
                  onClick={() => window.multiLauncher.revealPath(profile.paths.launcherPath)}
                >
                  <FolderOpen size={14} />
                  <span>{t(lang, "定位", "Reveal")}</span>
                </button>
              </div>

              {!profile.useDefaultHome && profile.credentialScope && (
                <div className="path-box">
                  <div>
                    <div style={{ fontWeight: 650 }}>
                      {t(lang, "独立账号凭据隔离文件", "Isolated Credential Storage")}
                    </div>
                    <div className="mono-text">
                      {profile.paths.profileHome}\.gemini\jetski-standalone-oauth-token (scope: {profile.credentialScope})
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="surface-card">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap",
                marginBottom: 8
              }}
            >
              <h3 className="surface-title" style={{ margin: 0 }}>
                {profile.engine === "antigravity"
                  ? t(lang, "手动同步 Antigravity 技能、MCP 与历史会话", "Sync Antigravity Skills, MCP & Conversations")
                  : t(lang, "手动同步 Codex 技能、MCP 与历史会话", "Sync Codex Skills, MCP & Sessions")}
              </h3>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <span className="status-chip pass">
                  {t(lang, "当前登录账号：", "Account: ")}
                  {formatAccountText(syncInspection?.targetAccount)}
                </span>
                {profileStats && (
                  <span className="count-pill">
                    {t(
                      lang,
                      `当前会话：${profileStats.conversationCount} 条`,
                      `Chats: ${profileStats.conversationCount}`
                    )}
                  </span>
                )}
              </div>
            </div>
            <p className="surface-desc">
              {profile.useDefaultHome
                ? t(
                    lang,
                    "当前配置已与默认主窗口实时共享，无需从默认主窗口手动拷贝；如需从其他同引擎同账号配置导入对话，请在下方选择来源。",
                    "Already sharing live history with default window. Select another same-engine profile below if needed."
                  )
                : profile.engine === "antigravity"
                  ? t(
                      lang,
                      "严格限定在 Antigravity 引擎内部同步，并默认核验源/目标 Google 账号一致，防止不同软件或不同账号的聊天记录混在一起（同步前请关闭目标窗口）。",
                      "Strictly limited to Antigravity sources with automatic Google account verification to prevent cross-engine or cross-account leaks."
                    )
                  : t(
                      lang,
                      "严格限定在 Codex 引擎内部同步，并默认核验源/目标 ChatGPT 账号一致、自动过滤异账号会话文件，且重建本地索引避免跨目录串写（同步前请关闭目标窗口）。",
                      "Strictly limited to Codex sources with ChatGPT account verification, per-session creator_account_id filtering, and isolated local index rebuild."
                    )}
            </p>
            <div className="form-grid">
              <div className="form-row-2">
                <div className="field-group">
                  <label className="field-label">
                    {profile.engine === "antigravity"
                      ? t(lang, "同步来源（仅限 Antigravity）", "Sync Source (Antigravity Only)")
                      : t(lang, "同步来源（仅限 Codex）", "Sync Source (Codex Only)")}
                  </label>
                  <select
                    className="select-input"
                    value={syncSource}
                    onChange={(e) => setSyncSource(e.target.value)}
                  >
                    {inspectedSources.length > 0 ? (
                      inspectedSources.map((src) => (
                        <option key={src.id} value={src.id}>
                          {formatSourceOptionLabel(src)}
                        </option>
                      ))
                    ) : (
                      <>
                        {!profile.useDefaultHome && (
                          <option value="default">
                            {profile.engine === "antigravity"
                              ? t(lang, "本机默认 Antigravity 主窗口 (~/.gemini)", "Default Antigravity (~/.gemini)")
                              : t(lang, "本机默认 Codex (~/.codex)", "Default Codex (~/.codex)")}
                          </option>
                        )}
                        {peerProfiles.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.id})
                          </option>
                        ))}
                      </>
                    )}
                  </select>
                </div>

                <div className="field-group">
                  <label className="field-label">{t(lang, "对话同步策略", "Sync Strategy")}</label>
                  <select
                    className="select-input"
                    value={syncMode}
                    onChange={(e) => setSyncMode(e.target.value as "merge" | "replace")}
                  >
                    <option value="merge">
                      {profile.engine === "codex"
                        ? t(lang, "安全增量合并（推荐 · 保留双方会话并自动过滤异账号）", "Safe Merge (Keep both sides & filter foreign accounts)")
                        : t(lang, "安全增量合并（推荐 · 保留双方所有对话）", "Safe Merge (Keep both sides)")}
                    </option>
                    <option value="replace">
                      {profile.engine === "codex"
                        ? t(lang, "完全镜像同步（仅保留来源中的同账号会话）", "Mirror Replace (Match same-account source sessions)")
                        : t(lang, "完全镜像同步（使目标与来源对话完全一致）", "Mirror Replace (Match source exactly)")}
                    </option>
                  </select>
                </div>
              </div>

              <div className="form-row-2">
                <label className="toggle-card" style={{ cursor: "pointer" }}>
                  <span>
                    {profile.engine === "antigravity"
                      ? t(lang, "同步 Antigravity 历史对话与产物 (conversations / brain)", "Sync Antigravity Conversations & Brain")
                      : t(lang, "同步 Codex 历史会话记录 (sessions / session_index)", "Sync Codex Session History (sessions / session_index)")}
                  </span>
                  <input
                    type="checkbox"
                    checked={syncConv}
                    onChange={(e) => setSyncConv(e.target.checked)}
                  />
                </label>
                <label className="toggle-card" style={{ cursor: "pointer" }}>
                  <span>
                    {profile.engine === "antigravity"
                      ? t(lang, "同步 MCP、Skills 与全局设置", "Sync MCP, Skills & Settings")
                      : t(lang, "同步 AGENTS.md、MCP、Skills 与插件", "Sync AGENTS.md, MCP, Skills & Plugins")}
                  </span>
                  <input
                    type="checkbox"
                    checked={syncConfig}
                    onChange={(e) => setSyncConfig(e.target.checked)}
                  />
                </label>
              </div>

              {selectedSourceCandidate && syncConv && !selectedSourceCandidate.syncAllowedByDefault && (
                <div
                  className="toggle-card"
                  style={{
                    borderColor: "rgba(220,38,38,0.45)",
                    background: "rgba(220,38,38,0.05)",
                    flexDirection: "column",
                    alignItems: "stretch",
                    gap: 8
                  }}
                >
                  <div style={{ fontSize: 13, fontWeight: 700, color: "var(--danger)" }}>
                    {selectedSourceCandidate.accountMatch === "mismatch"
                      ? t(
                          lang,
                          "检测到跨账号同步风险，已默认拦截",
                          "Cross-account conversation sync blocked by default"
                        )
                      : t(
                          lang,
                          "无法识别来源登录账号，已默认拦截防串号",
                          "Unverified source account blocked by default"
                        )}
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                    {selectedSourceCandidate.reason}
                  </div>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 12.5 }}>
                    <input
                      type="checkbox"
                      checked={allowCrossAccount}
                      onChange={(e) => setAllowCrossAccount(e.target.checked)}
                    />
                    <span>
                      {t(
                        lang,
                        "我已知晓来源与目标账号不同（或来源账号未识别），仍强制允许本次同步",
                        "I understand the accounts differ (or source is unverified) and explicitly allow this sync"
                      )}
                    </span>
                  </label>
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 10 }}>
                {isRunning && syncConv && (
                  <span style={{ fontSize: 12, color: "var(--danger)" }}>
                    {t(lang, "同步对话前请先点击右上角「停止实例」关闭此窗口", "Stop this window before syncing conversations")}
                  </span>
                )}
                <button
                  className="btn btn-primary"
                  disabled={
                    syncing ||
                    !syncSource ||
                    (!syncConfig && !syncConv) ||
                    (isRunning && syncConv) ||
                    (profile.useDefaultHome && syncSource === "default") ||
                    (requiresCrossAccountConfirm && !allowCrossAccount)
                  }
                  onClick={handleSyncNow}
                >
                  <Share2 size={14} />
                  <span>
                    {syncing
                      ? t(lang, "正在同步...", "Syncing...")
                      : t(lang, "立即执行同步", "Sync Now")}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === "logs" && (
        <div>
          <div className="surface-card">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 12
              }}
            >
              <h3 className="surface-title">{t(lang, "启动诊断日志", "Launch Log")}</h3>
              <button className="btn" onClick={loadBackupsAndLogs}>
                <RefreshCw size={14} />
                <span>{t(lang, "刷新日志", "Refresh")}</span>
              </button>
            </div>
            <pre className="log-viewer">{launchLog || "No logs yet."}</pre>
          </div>

          <div className="surface-card">
            <h3 className="surface-title">{t(lang, "自动配置备份", "Config Backups")}</h3>
            <p className="surface-desc">
              {t(
                lang,
                "每次修改配置前会自动生成快照，可随时一键回滚。",
                "Snapshots created automatically before profile updates."
              )}
            </p>
            {backups.length === 0 ? (
              <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
                {t(lang, "暂无历史备份记录。", "No config backups yet.")}
              </div>
            ) : (
              <div className="running-list">
                {backups.map((b) => (
                  <div key={b.backupPath} className="running-row">
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{b.fileName}</div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {new Date(b.createdAt).toLocaleString()} · {b.sizeBytes} bytes
                      </div>
                    </div>
                    <button
                      className="btn"
                      onClick={async () => {
                        await window.multiLauncher.restoreConfigBackup({
                          profileId: profile.id,
                          backupPath: b.backupPath
                        });
                        onNotify(t(lang, "已恢复该备份配置", "Backup restored"));
                      }}
                    >
                      <History size={14} />
                      <span>{t(lang, "恢复此快照", "Restore")}</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "danger" && (
        <div className="surface-card">
          <h3 className="surface-title">{t(lang, "生命周期管理", "Lifecycle & Removal")}</h3>
          <p className="surface-desc">
            {t(
              lang,
              "可先将配置移入回收站（保留本地数据与登录态），或彻底销毁所有隔离文件与系统凭据。",
              "Soft-remove to hide from sidebar, or permanently wipe all isolated directories and credentials."
            )}
          </p>

          <div className="form-grid">
            {profile.status === "active" ? (
              <div className="toggle-card">
                <div>
                  <div style={{ fontWeight: 650 }}>
                    {t(lang, "移出活动列表（保留数据）", "Soft Remove (Keep Data)")}
                  </div>
                  <div className="field-hint">
                    {t(
                      lang,
                      "从默认侧边栏隐藏，后续勾选“显示已移除配置”可随时恢复。",
                      "Hide profile without deleting its conversations or login state."
                    )}
                  </div>
                </div>
                <button
                  className="btn"
                  onClick={async () => {
                    await window.multiLauncher.deleteProfile(profile.id);
                    onUpdated();
                    onNotify(t(lang, "已移入回收站", "Profile soft-removed"));
                  }}
                >
                  {t(lang, "暂时移除", "Remove")}
                </button>
              </div>
            ) : (
              <div className="toggle-card">
                <div>
                  <div style={{ fontWeight: 650 }}>
                    {t(lang, "恢复此配置", "Restore Profile")}
                  </div>
                  <div className="field-hint">
                    {t(lang, "重新恢复至活动列表。", "Restore profile to active list.")}
                  </div>
                </div>
                <button
                  className="btn btn-primary"
                  onClick={async () => {
                    await window.multiLauncher.restoreProfile(profile.id);
                    onUpdated();
                    onNotify(t(lang, "配置已恢复", "Profile restored"));
                  }}
                >
                  <ArchiveRestore size={14} />
                  <span>{t(lang, "恢复配置", "Restore")}</span>
                </button>
              </div>
            )}

            <div className="toggle-card" style={{ borderColor: "rgba(220,38,38,0.35)" }}>
              <div>
                <div style={{ fontWeight: 700, color: "var(--danger)" }}>
                  {profile.useDefaultHome
                    ? t(lang, "移除此默认主窗口快捷配置", "Delete Default Window Entry")
                    : t(lang, "永久销毁配置与隔离数据", "Permanently Delete & Wipe Data")}
                </div>
                <div className="field-hint">
                  {profile.useDefaultHome
                    ? t(
                        lang,
                        "仅从多开管理器中移除此快捷入口与桌面脚本，绝不会删除本机默认 ~/.gemini 聊天记录与登录态。",
                        "Removes only the launcher entry and shortcut; native ~/.gemini data is never deleted."
                      )
                    : t(
                        lang,
                        "自动停止实例并彻底删除该配置的独立主目录、user-data-dir、快捷启动器及独立凭据域，不可恢复。",
                        "Stops running instance and permanently deletes isolated directories, shortcuts, and keyring credentials."
                      )}
                </div>
              </div>
              <button
                className="btn btn-danger"
                onClick={async () => {
                  const ok = window.confirm(
                    profile.useDefaultHome
                      ? t(
                          lang,
                          `确定从多开管理器中移除 "${profile.name}" 快捷入口吗？（本机默认 Antigravity 数据不会被删除）`,
                          `Remove "${profile.name}" launcher entry? (Native Antigravity data is preserved)`
                        )
                      : t(
                          lang,
                          `确定永久销毁配置 "${profile.name}" 及其所有本地隔离目录吗？此操作不可撤销。`,
                          `Permanently delete "${profile.name}" and wipe its isolated directories?`
                        )
                  );
                  if (!ok) return;
                  await window.multiLauncher.permanentlyDeleteProfile(profile.id);
                  onDeleted();
                  onNotify(t(lang, "已移除该配置", "Profile permanently deleted"));
                }}
              >
                <Trash2 size={14} />
                <span>{profile.useDefaultHome ? t(lang, "移除入口", "Remove Entry") : t(lang, "永久销毁", "Delete Permanently")}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
