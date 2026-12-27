import { ensureCodexWindowsSandbox } from "./codex-windows-sandbox.js";
import { resolveCodexCliExecutable } from "./cli-resolver.js";
import { spawn } from "node:child_process";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  AccountIdentitySummary,
  ConfigBackupItem,
  CreateProfileInput,
  EngineType,
  ProfileConversationStats,
  ProfileRecord,
  ProfileSyncInspection,
  ProviderModelsResult,
  ProviderTestResult,
  SyncResourcesInput,
  SyncResourcesResult,
  SyncSourceCandidate,
  UpdateProfileInput
} from "../../src/shared/types.js";
import {
  assertDirectoryMatchesEngine,
  compareAccountIdentities,
  detectDefaultEngineAccountIdentity,
  detectProfileAccountIdentity,
  formatAccountBrief
} from "./account-identity.js";
import {
  buildAntigravityLaunchSpec,
  clearAntigravityCredentialScope,
  countAntigravityConversations,
  getProfileAntigravityDataSubdirName,
  getProfileGeminiDir,
  inheritAntigravityConfigAndSkills,
  listAntigravityConfigBackups,
  prepareAntigravityProfileEnvironment,
  restoreAntigravityConfigBackup,
  syncAntigravityConversations,
  writeAntigravityProfileConfig
} from "./antigravity-config.js";
import {
  allocateHansDebugPort,
  ensureChineseGeminiRules,
  extractRemoteDebuggingPort,
  hasActiveHansMonitor,
  releaseHansDebugPort,
  startProfileHansMonitor,
  stopProfileHansMonitor
} from "./antigravity-hans.js";
import {
  buildCodexLaunchSpec,
  countCodexSessions,
  inheritDefaultCodexResources,
  listCodexConfigBackups,
  restoreCodexConfigBackup,
  syncCodexSessionHistory,
  writeCodexAuth,
  writeCodexConfig
} from "./codex-config.js";
import { ensureDir, pathExists } from "./fs-utils.js";
import { generateProfileLauncher, getProfileLogDir } from "./launcher.js";
import {
  findWindowsCodexAppxDesktopApp,
  needsCodexRestart,
  codexPackageCommand,
  getDefaultAntigravityUserDataDir,
  getDefaultCodexHome,
  getDefaultGeminiDir,
  getRealHomeDir,
  getRuntimePlatform,
  isWindowsAppsPath,
  isWindowsCodexGuiExecutable,
  launcherFileName,
  resolveAntigravityApp,
  resolveCodexApp
} from "./paths.js";
import { fetchProviderModels, testProviderConnection } from "./provider-test.js";
import {
  createProfileRecord,
  findProfile,
  getEffectiveStorageRoots,
  getSettings,
  listProfiles,
  removeProfileRecord,
  restoreProfileRecord,
  softDeleteProfileRecord,
  updateProfileLaunchMetadata,
  updateProfilePathsRecord,
  updateProfileRecord
} from "./registry.js";
import {
  findRunningProfilePrimaryProcess,
  findTrackedElevatedAntigravityPid,
  inspectProfilesRuntime,
  stopOrphanProfileHelpers,
  stopProfileProcesses
} from "./runtime.js";
import { deleteProfileSecret, getProfileSecret, upsertProfileSecret } from "./secrets.js";
import { runAntigravityAsAdministrator } from "./windows-antigravity-elevation.js";
import { ensureWindowsAppxDesktopCache } from "./windows-appx-cache.js";
import {
  focusWindowsProcessWindow,
  restoreWindowsDesktopTaskbarIdentity
} from "./windows-window-helper.js";

function requiresSecretApiKey(profile: ProfileRecord): boolean {
  return (
    profile.auth.mode !== "google_account" &&
    profile.auth.mode !== "chatgpt_account"
  );
}

async function mustFindProfile(profileId: string): Promise<ProfileRecord> {
  const profile = await findProfile(profileId);
  if (!profile) {
    throw new Error(`Profile not found: ${profileId}`);
  }
  return profile;
}

export async function getRuntimeStatus() {
  const profiles = await listProfiles(false);
  return inspectProfilesRuntime(profiles);
}

export async function createProfile(
  input: CreateProfileInput
): Promise<{ profile: ProfileRecord; launcherPath: string }> {
  if (!input.name?.trim()) {
    throw new Error("Profile 名称不能为空。");
  }
  const needsKey =
    input.authMode !== "google_account" && input.authMode !== "chatgpt_account";
  if (needsKey && !input.provider.apiKey?.trim()) {
    throw new Error("当前认证模式需要提供有效的 API Key。");
  }

  const profile = await createProfileRecord(input);
  try {
    if (needsKey && input.provider.apiKey?.trim()) {
      await upsertProfileSecret(profile.id, input.provider.apiKey.trim());
    }

    if (profile.engine === "antigravity") {
      await prepareAntigravityProfileEnvironment(profile, {
        linkDeveloperDotfiles: input.linkDeveloperDotfiles ?? true
      });
      if (!profile.useDefaultHome) {
        if (input.inheritDefaultConfig) {
          await inheritAntigravityConfigAndSkills(profile, getDefaultGeminiDir());
        }
        if (input.syncHistory?.enabled) {
          const source = await resolveAntigravitySource(input, profile);
          await assertDirectoryMatchesEngine(source.geminiDir, "antigravity");
          await syncAntigravityConversations(profile, source.geminiDir, "merge");
        }
        await writeAntigravityProfileConfig(profile);
      }
    } else {
      if (input.inheritDefaultConfig) {
        await inheritDefaultCodexResources(profile, getDefaultCodexHome());
      }
      if (input.syncHistory?.enabled) {
        const source = await resolveCodexSource(input, profile);
        await assertDirectoryMatchesEngine(source.codexHome, "codex");
        await syncCodexSessionHistory(profile, source.codexHome, {
          mode: "merge",
          targetAccountId: source.account.accountId,
          allowCrossAccount: false
        });
      }
      if (needsKey && input.provider.apiKey?.trim()) {
        await writeCodexAuth(profile, input.provider.apiKey.trim());
      }
      await writeCodexConfig(profile, { preserveExtraSections: true });
    }

    const launcher = await generateProfileLauncher(profile);
    return {
      profile,
      launcherPath: launcher.launcherPath
    };
  } catch (err) {
    await removeProfileRecord(profile.id).catch(() => undefined);
    await deleteProfileSecret(profile.id).catch(() => undefined);
    throw err;
  }
}

async function resolveAntigravitySource(
  input: CreateProfileInput,
  target: ProfileRecord
): Promise<{ geminiDir: string; account: AccountIdentitySummary }> {
  const firstSource = input.syncHistory?.sources?.[0];
  if (firstSource?.type === "profile") {
    const sourceId = firstSource.profileId?.trim();
    if (!sourceId) {
      throw new Error("指定的历史同步来源配置 ID 不能为空。");
    }
    const srcProfile = await findProfile(sourceId);
    if (!srcProfile || srcProfile.status === "deleted") {
      throw new Error(`未找到可用的历史同步来源配置：${sourceId}`);
    }
    if (srcProfile.engine !== "antigravity") {
      throw new Error(
        `引擎不匹配：配置「${srcProfile.name}」属于 Codex，不能同步到 Antigravity 配置。`
      );
    }
    if (srcProfile.id === target.id) {
      throw new Error("不能将配置的历史对话同步到自身。");
    }
    return {
      geminiDir: getProfileGeminiDir(srcProfile),
      account: await detectProfileAccountIdentity(srcProfile)
    };
  }
  return {
    geminiDir: getDefaultGeminiDir(),
    account: await detectDefaultEngineAccountIdentity(
      "antigravity",
      target.antigravityVariant ?? "antigravity_app"
    )
  };
}

async function resolveCodexSource(
  input: CreateProfileInput,
  target: ProfileRecord
): Promise<{ codexHome: string; account: AccountIdentitySummary }> {
  const firstSource = input.syncHistory?.sources?.[0];
  if (firstSource?.type === "profile") {
    const sourceId = firstSource.profileId?.trim();
    if (!sourceId) {
      throw new Error("指定的历史同步来源配置 ID 不能为空。");
    }
    const srcProfile = await findProfile(sourceId);
    if (!srcProfile || srcProfile.status === "deleted") {
      throw new Error(`未找到可用的历史同步来源配置：${sourceId}`);
    }
    if (srcProfile.engine !== "codex") {
      throw new Error(
        `引擎不匹配：配置「${srcProfile.name}」属于 Antigravity，不能同步到 Codex 配置。`
      );
    }
    if (srcProfile.id === target.id) {
      throw new Error("不能将配置的历史对话同步到自身。");
    }
    return {
      codexHome: srcProfile.paths.profileHome,
      account: await detectProfileAccountIdentity(srcProfile)
    };
  }
  return {
    codexHome: getDefaultCodexHome(),
    account: await detectDefaultEngineAccountIdentity("codex")
  };
}

async function removeStaleLauncherIfMoved(
  previousLauncherPath: string | undefined,
  nextLauncherPath: string
): Promise<void> {
  if (!previousLauncherPath) return;
  const prevResolved = path.resolve(previousLauncherPath);
  const nextResolved = path.resolve(nextLauncherPath);
  if (prevResolved.toLowerCase() === nextResolved.toLowerCase()) return;
  if (path.dirname(prevResolved).toLowerCase() !== path.dirname(nextResolved).toLowerCase()) {
    return;
  }
  await fs.rm(prevResolved, { recursive: true, force: true }).catch(() => undefined);
}

export async function rebuildProfileLauncher(
  profileId: string
): Promise<{ launcherPath: string; executablePath: string }> {
  let profile = await mustFindProfile(profileId);
  const previousLauncherPath = profile.paths.launcherPath;
  const launcherDir = previousLauncherPath
    ? path.dirname(previousLauncherPath)
    : (await getEffectiveStorageRoots()).launcherRoot;
  const desiredLauncherPath = path.join(
    launcherDir,
    launcherFileName(profile.name, profile.engine)
  );
  if (
    !previousLauncherPath ||
    path.resolve(previousLauncherPath).toLowerCase() !==
      path.resolve(desiredLauncherPath).toLowerCase()
  ) {
    profile = await updateProfilePathsRecord(profile.id, {
      launcherPath: desiredLauncherPath
    });
  }
  const generated = await generateProfileLauncher(profile);
  await removeStaleLauncherIfMoved(previousLauncherPath, generated.launcherPath);
  return generated;
}

export async function updateProfile(
  input: UpdateProfileInput
): Promise<{ profile: ProfileRecord; launcherPath: string }> {
  const existingProfile = await findProfile(input.profileId);
  const previousLauncherPath = existingProfile?.paths.launcherPath;

  if (existingProfile && input.autoSyncConversationsFrom !== undefined) {
    const trimmedAutoSync = input.autoSyncConversationsFrom.trim();
    const nextUseDefaultHome =
      existingProfile.engine === "antigravity" && input.useDefaultHome !== undefined
        ? Boolean(input.useDefaultHome)
        : Boolean(existingProfile.useDefaultHome);
    if (trimmedAutoSync && !nextUseDefaultHome) {
      let sourceAccount: AccountIdentitySummary;
      if (trimmedAutoSync === "default") {
        sourceAccount = await detectDefaultEngineAccountIdentity(
          existingProfile.engine,
          existingProfile.antigravityVariant ?? "antigravity_app"
        );
      } else {
        const srcProfile = await findProfile(trimmedAutoSync);
        if (!srcProfile || srcProfile.status === "deleted") {
          throw new Error(`自动同步来源配置不存在或已移除：${trimmedAutoSync}`);
        }
        if (srcProfile.engine !== existingProfile.engine) {
          throw new Error(
            `无法设置跨软件自动同步：来源「${srcProfile.name}」与目标「${existingProfile.name}」不属于同一客户端引擎。`
          );
        }
        if (srcProfile.id === existingProfile.id) {
          throw new Error("自动同步来源不能设为配置自身。");
        }
        sourceAccount = await detectProfileAccountIdentity(srcProfile);
      }
      const targetAccount = await detectProfileAccountIdentity(existingProfile);
      const match = compareAccountIdentities(sourceAccount, targetAccount);
      if (!match.syncAllowedByDefault) {
        throw new Error(
          `已阻止设置跨账号自动同步：${match.reason ?? "来源与目标账号不匹配"}。请仅在同账号配置之间启用自动同步。`
        );
      }
    }
  }

  const profile = await updateProfileRecord(input);

  if (requiresSecretApiKey(profile) && input.provider.apiKey?.trim()) {
    await upsertProfileSecret(profile.id, input.provider.apiKey.trim());
  }

  if (profile.engine === "antigravity") {
    await prepareAntigravityProfileEnvironment(profile);
    await writeAntigravityProfileConfig(profile, { createBackup: true });
  } else {
    if (requiresSecretApiKey(profile) && input.provider.apiKey?.trim()) {
      await writeCodexAuth(profile, input.provider.apiKey.trim());
    }
    await writeCodexConfig(profile, { preserveExtraSections: true, createBackup: true });
  }

  const launcher = await generateProfileLauncher(profile);
  await removeStaleLauncherIfMoved(previousLauncherPath, launcher.launcherPath);
  return {
    profile,
    launcherPath: launcher.launcherPath
  };
}

export async function openProfile(
  profileId: string,
  options: { elevatedWorker?: boolean; remoteDebuggingPort?: number } = {}
): Promise<{ pid: number | null; focusedExisting?: boolean; codexRestartRequired?: boolean }> {
  const profile = await mustFindProfile(profileId);
  const log = await createLaunchLogger(profile);

  await log("openProfile started", {
    id: profile.id,
    name: profile.name,
    engine: profile.engine,
    variant: profile.antigravityVariant,
    authMode: profile.auth.mode,
    userDataDir: profile.paths.userDataDir,
    profileHome: profile.paths.profileHome
  });

  try {
    const secretKey = requiresSecretApiKey(profile)
      ? await getProfileSecret(profile.id)
      : null;

    const runningPrimary = await findRunningProfilePrimaryProcess(profile);
    if (runningPrimary) {
      await log("detected existing running instance for profile", {
        existingPid: runningPrimary.pid,
        existingExecutable: runningPrimary.executablePath
      });
    }

    let launchSpec: {
      command: string;
      args: string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
    };
    let codexRestartRequired = false;
    let codexWindowsAppUserModelId: string | null = null;
    let hansDebugPort: number | undefined;
    const settings = await getSettings();

    if (profile.engine === "antigravity") {
      await prepareAntigravityProfileEnvironment(profile);
      await writeAntigravityProfileConfig(profile);

      if (settings.antigravityChineseAiRules) {
        try {
          const added = await ensureChineseGeminiRules(getProfileGeminiDir(profile));
          if (added) {
            await log("ensured Simplified Chinese global AI rule in GEMINI.md");
          }
        } catch (ruleErr) {
          await log("failed to ensure Chinese GEMINI.md rule (continuing launch)", {
            error: ruleErr instanceof Error ? ruleErr.message : String(ruleErr)
          });
        }
      }

      if (!profile.useDefaultHome && profile.autoSyncConversationsFrom && !runningPrimary) {
        try {
          await stopOrphanProfileHelpers(profile).catch(() => undefined);
          let sourceGemini: string | null = null;
          let sourceAccount: AccountIdentitySummary | null = null;
          if (profile.autoSyncConversationsFrom === "default") {
            sourceGemini = getDefaultGeminiDir();
            sourceAccount = await detectDefaultEngineAccountIdentity(
              "antigravity",
              profile.antigravityVariant ?? "antigravity_app"
            );
          } else {
            const srcProfile = await findProfile(profile.autoSyncConversationsFrom);
            if (
              !srcProfile ||
              srcProfile.status === "deleted" ||
              srcProfile.engine !== "antigravity" ||
              srcProfile.id === profile.id
            ) {
              await log("skipped auto-sync: invalid or cross-engine source profile", {
                from: profile.autoSyncConversationsFrom
              });
            } else {
              sourceGemini = getProfileGeminiDir(srcProfile);
              sourceAccount = await detectProfileAccountIdentity(srcProfile);
            }
          }

          if (sourceGemini && sourceAccount) {
            const targetAccount = await detectProfileAccountIdentity(profile);
            const match = compareAccountIdentities(sourceAccount, targetAccount);
            if (!match.syncAllowedByDefault) {
              await log("skipped auto-sync: account isolation guard blocked mismatch", {
                from: profile.autoSyncConversationsFrom,
                sourceAccount: formatAccountBrief(sourceAccount),
                targetAccount: formatAccountBrief(targetAccount),
                status: match.status
              });
            } else {
              const syncRes = await syncAntigravityConversations(profile, sourceGemini, "merge");
              await log("auto-synced Antigravity conversations before launch", {
                from: profile.autoSyncConversationsFrom,
                syncedConversations: syncRes.syncedConversations,
                copiedItems: syncRes.copiedItems
              });
            }
          }
        } catch (syncErr) {
          await log("auto-sync conversations warning (continuing launch)", {
            error: syncErr instanceof Error ? syncErr.message : String(syncErr)
          });
        }
      }

      const resolved = resolveAntigravityApp(
        profile.paths.appPath,
        profile.antigravityVariant ?? "antigravity_app"
      );
      let executablePath = resolved.executablePath;
      if (runningPrimary?.executablePath && (await pathExists(runningPrimary.executablePath))) {
        executablePath = runningPrimary.executablePath;
      }
      if (!(await pathExists(executablePath))) {
        throw new Error(
          `未找到 Antigravity 可执行文件: ${executablePath}。请在配置详情或设置中指定正确的安装路径。`
        );
      }
      if (settings.antigravityChineseUi && !runningPrimary) {
        if (options.remoteDebuggingPort) {
          hansDebugPort = options.remoteDebuggingPort;
          await log("using parent-allocated CDP port in elevated worker", {
            port: hansDebugPort
          });
        } else {
          try {
            hansDebugPort = await allocateHansDebugPort(
              profile.id,
              profile.antigravityVariant ?? "antigravity_app"
            );
            await log("allocated CDP remote debugging port for Chinese UI localization", {
              port: hansDebugPort
            });
          } catch (portErr) {
            await log("failed to allocate CDP port for Chinese UI localization", {
              error: portErr instanceof Error ? portErr.message : String(portErr)
            });
          }
        }
      }

      launchSpec = buildAntigravityLaunchSpec(profile, executablePath, secretKey, {
        remoteDebuggingPort: hansDebugPort
      });
    } else {
      const codexConfigPath = path.join(profile.paths.profileHome, "config.toml");
      // For ChatGPT account login profiles, preserve any existing config.toml so in-app model switches stay intact
      if (profile.auth.mode !== "chatgpt_account" || !(await pathExists(codexConfigPath))) {
        await writeCodexConfig(profile, { preserveExtraSections: true });
      }
      if (requiresSecretApiKey(profile) && secretKey) {
        await writeCodexAuth(profile, secretKey);
      }

      const installedAppx =
        getRuntimePlatform() === "win32" ? findWindowsCodexAppxDesktopApp() : null;
      if (installedAppx) {
        codexWindowsAppUserModelId = `${installedAppx.packageFamilyName}!${installedAppx.applicationId}`;
      }

      let executablePath: string;
      if (
        runningPrimary?.executablePath &&
        (await pathExists(runningPrimary.executablePath)) &&
        !isWindowsAppsPath(runningPrimary.executablePath) &&
        isWindowsCodexGuiExecutable(runningPrimary.executablePath)
      ) {
        // Use the exact same cached ChatGPT.exe binary as the already-running instance so second-instance IPC matches 100%
        executablePath = runningPrimary.executablePath;
        codexRestartRequired = needsCodexRestart(executablePath, installedAppx);
        await log("reusing running instance binary for second-instance wake", { executablePath });
      } else {
        const resolved = resolveCodexApp(profile.paths.appPath, installedAppx);
        executablePath = resolved.executablePath;

        if (
          getRuntimePlatform() === "win32" &&
          (!(await pathExists(executablePath)) ||
            isWindowsAppsPath(executablePath) ||
            !isWindowsCodexGuiExecutable(executablePath))
        ) {
          if (!installedAppx?.desktopAlias) {
            await log("resolving Windows AppX desktop cache", { requested: executablePath });
            const cached = await ensureWindowsAppxDesktopCache(installedAppx ?? undefined);
            if (cached) {
              executablePath = cached.cachedExecutablePath;
              await log("using Windows AppX cached binary", { executablePath });
            }
          }
        }
      }

      if (!(await pathExists(executablePath)) || !isWindowsCodexGuiExecutable(executablePath)) {
        throw new Error(
          `未找到可用的 Codex 桌面端可执行文件: ${executablePath}。请确认已安装 Codex 桌面端（ChatGPT.exe）或在设置中指定路径。`
        );
      }
      launchSpec = buildCodexLaunchSpec(profile, executablePath, secretKey);
      const packageCommand = codexPackageCommand(executablePath, installedAppx);
      if (packageCommand) {
        if (!runningPrimary) {
          const status = await ensureCodexWindowsSandbox(profile, executablePath)
            .catch((error: unknown) => error instanceof Error ? error.name : "error");
          await log("checked Codex Windows sandbox", { status });
        }
        // Keep the real app directory as cwd and pass the isolated environment unchanged.
        launchSpec.command = packageCommand;
        codexWindowsAppUserModelId = null;
        await log("using Windows package execution alias", { packageCommand });
      }
    }

    await generateProfileLauncher(profile);
    await log("spawning isolated process", {
      command: launchSpec.command,
      args: launchSpec.args,
      cwd: launchSpec.cwd,
      credentialScope: profile.credentialScope,
      apiKeyInjected: Boolean(secretKey),
      wakingExistingPid: runningPrimary?.pid ?? null
    });

    const outputLogPath = path.join(getProfileLogDir(profile), "desktop-output.log");
    const outFd = nodeFs.openSync(outputLogPath, "a");

    const child = spawn(launchSpec.command, launchSpec.args, {
      cwd: launchSpec.cwd,
      env: launchSpec.env,
      detached: true,
      windowsHide: false,
      stdio: ["ignore", outFd, outFd]
    });

    let earlyExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let spawnErr: NodeJS.ErrnoException | null = null;

    child.once("error", (err) => {
      spawnErr = err;
      try {
        nodeFs.closeSync(outFd);
      } catch {
        // ignore
      }
      void log("process spawn error", { error: err.message });
    });

    child.once("spawn", () => {
      try {
        nodeFs.closeSync(outFd);
      } catch {
        // ignore
      }
      void log("process spawned", { pid: child.pid ?? null });
    });

    child.once("exit", (code, signal) => {
      earlyExit = { code, signal };
      void log("spawned process exited", { pid: child.pid ?? null, code, signal });
    });

    child.unref();

    await new Promise((r) => setTimeout(r, runningPrimary ? 600 : 900));
    const launchError = spawnErr as NodeJS.ErrnoException | null;
    if (launchError) {
      if (
        launchError.code === "EACCES" &&
        getRuntimePlatform() === "win32" &&
        profile.engine === "antigravity" &&
        process.versions.electron &&
        !(process as NodeJS.Process & { defaultApp?: boolean }).defaultApp &&
        !options.elevatedWorker &&
        await runAntigravityAsAdministrator(profile.id, {
          executablePath: launchSpec.command,
          hansPort: hansDebugPort
        })
      ) {
        const launchedProfile = await findProfile(profile.id);
        const pid = launchedProfile?.launch.lastKnownPid ?? null;
        await log("Antigravity launched through Windows elevation", { pid, hansDebugPort });
        if (hansDebugPort) {
          void startProfileHansMonitor(
            profile.id,
            hansDebugPort,
            profile.antigravityVariant ?? "antigravity_app"
          ).then((started) =>
            log("Antigravity-Hans dynamic Chinese UI monitor status (elevated launch)", {
              port: hansDebugPort,
              started
            })
          );
        }
        return { pid, focusedExisting: Boolean(runningPrimary) };
      }
      throw launchError;
    }

    // Case 1: Waking an already-running instance (e.g. hidden in Windows system tray or behind other windows)
    if (runningPrimary) {
      if (getRuntimePlatform() === "win32") {
        const focusRes = await focusWindowsProcessWindow(
          runningPrimary.pid, 4500, profile.engine === "codex" ? "codex-wake" : "default"
        );
        await log("focused existing profile window", { ...focusRes });
      }
      await updateProfileLaunchMetadata(profile.id, runningPrimary.pid);
      if (
        profile.engine === "antigravity" &&
        settings.antigravityChineseUi &&
        !options.elevatedWorker &&
        !hasActiveHansMonitor(profile.id) &&
        runningPrimary.command
      ) {
        const existingPort = extractRemoteDebuggingPort(runningPrimary.command);
        if (existingPort) {
          void startProfileHansMonitor(
            profile.id,
            existingPort,
            profile.antigravityVariant ?? "antigravity_app"
          ).then((started) =>
            log("Antigravity-Hans re-attached to existing profile window", {
              port: existingPort,
              started
            })
          );
        }
      }
      return { pid: runningPrimary.pid, focusedExisting: true, codexRestartRequired };
    }

    // Case 2: Fresh launch — wait briefly to ensure the binary did not immediately die (e.g. broken stub/crash)
    if (earlyExit) {
      const postCheck = await findRunningProfilePrimaryProcess(profile);
      if (!postCheck) {
        const exitInfo = earlyExit as { code: number | null; signal: NodeJS.Signals | null };
        throw new Error(
          `隔离窗口进程启动后立即退出 (code=${exitInfo.code}, signal=${exitInfo.signal})。目标程序: ${launchSpec.command}。请检查启动日志排查原因。`
        );
      }
      if (getRuntimePlatform() === "win32") {
        const focusRes = await focusWindowsProcessWindow(
          postCheck.pid, 4500, profile.engine === "codex" ? "codex-start" : "default"
        );
        await log("focused newly detected profile window", { ...focusRes });
      }
      await updateProfileLaunchMetadata(profile.id, postCheck.pid);
      if (profile.engine === "antigravity" && hansDebugPort && !options.elevatedWorker) {
        void startProfileHansMonitor(
          profile.id,
          hansDebugPort,
          profile.antigravityVariant ?? "antigravity_app"
        ).then((started) =>
          log("Antigravity-Hans dynamic Chinese UI monitor status", {
            port: hansDebugPort,
            started
          })
        );
      }
      return { pid: postCheck.pid };
    }

    const spawnedPid = child.pid ?? null;
    await updateProfileLaunchMetadata(profile.id, spawnedPid);

    if (profile.engine === "antigravity" && hansDebugPort && !options.elevatedWorker) {
      void startProfileHansMonitor(
        profile.id,
        hansDebugPort,
        profile.antigravityVariant ?? "antigravity_app"
      ).then((started) =>
        log("Antigravity-Hans dynamic Chinese UI monitor status", {
          port: hansDebugPort,
          started
        })
      );
    }

    // Background Windows polish: restore native taskbar icon (AppUserModelId) & ensure window comes to foreground
    if (getRuntimePlatform() === "win32" && spawnedPid) {
      const focusWindow = async () => {
        if (codexWindowsAppUserModelId) {
          const identityRes = await restoreWindowsDesktopTaskbarIdentity(
            spawnedPid,
            codexWindowsAppUserModelId
          );
          if (identityRes) {
            await log("restored Windows desktop taskbar identity", { ...identityRes });
          }
        }
        const focusRes = await focusWindowsProcessWindow(
          spawnedPid, 18000, profile.engine === "codex" ? "codex-start" : "default"
        );
        await log("ensured fresh profile window foreground", { ...focusRes });
      };
      if (options.elevatedWorker) {
        await focusWindow();
      } else {
        void focusWindow();
      }
    }

    return { pid: spawnedPid };
  } catch (err) {
    releaseHansDebugPort(profile.id);
    await log("openProfile failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    throw err;
  }
}

export async function stopProfile(profileId: string): Promise<{ stoppedPids: number[] }> {
  stopProfileHansMonitor(profileId);
  const profile = await mustFindProfile(profileId);
  if (profile.engine === "antigravity" && getRuntimePlatform() === "win32") {
    const pid = await findTrackedElevatedAntigravityPid(profile);
    if (pid) {
      await runAntigravityAsAdministrator(profile.id, "stop");
      return { stoppedPids: [pid] };
    }
  }
  const stoppedPids = await stopProfileProcesses(profile);
  return { stoppedPids };
}

export async function syncProfileResources(
  input: SyncResourcesInput
): Promise<SyncResourcesResult> {
  const profile = await mustFindProfile(input.profileId);
  const copiedItems: string[] = [];
  let syncedConversations: number | undefined;
  let skippedForeignConversations: number | undefined;

  const targetAccount = await detectProfileAccountIdentity(profile);
  let sourceAccount: AccountIdentitySummary;
  let sourceLabel = "";

  if (input.syncConversations) {
    const runningTarget = await findRunningProfilePrimaryProcess(profile);
    if (runningTarget) {
      throw new Error(
        `目标窗口「${profile.name}」正在运行中 (PID ${runningTarget.pid})，请先点击「停止实例」关闭该窗口后再同步聊天记录，避免数据库锁定或数据错乱。`
      );
    }
    if (profile.engine === "antigravity") {
      await stopOrphanProfileHelpers(profile).catch(() => undefined);
    }
  }

  if (profile.engine === "antigravity") {
    if (profile.useDefaultHome && input.sourceType === "default") {
      throw new Error(
        "该配置已直接关联本机默认 Antigravity 主窗口，实时共享同一份聊天记录，无需手动同步。"
      );
    }

    let sourceGemini: string;
    if (input.sourceType === "profile") {
      const sourceProfileId = input.sourceProfileId?.trim();
      if (!sourceProfileId) {
        throw new Error("请先选择一个同为 Antigravity 引擎的来源配置。");
      }
      const src = await mustFindProfile(sourceProfileId);
      if (src.id === profile.id) {
        throw new Error("不能将配置同步到自身。");
      }
      if (src.engine !== "antigravity") {
        throw new Error(
          `已阻止跨软件同步：来源「${src.name}」属于 Codex，目标「${profile.name}」属于 Antigravity。`
        );
      }
      sourceGemini = getProfileGeminiDir(src);
      sourceAccount = await detectProfileAccountIdentity(src);
      sourceLabel = src.name;
    } else {
      sourceGemini = getDefaultGeminiDir();
      sourceAccount = await detectDefaultEngineAccountIdentity(
        "antigravity",
        profile.antigravityVariant ?? "antigravity_app"
      );
      sourceLabel = "本机默认 Antigravity (~/.gemini)";
    }

    const targetGemini = getProfileGeminiDir(profile);
    if (path.resolve(sourceGemini).toLowerCase() === path.resolve(targetGemini).toLowerCase()) {
      throw new Error("来源目录与目标目录相同，无需重复同步。");
    }
    await assertDirectoryMatchesEngine(sourceGemini, "antigravity");

    if (input.syncConversations) {
      const match = compareAccountIdentities(sourceAccount, targetAccount);
      if (!match.syncAllowedByDefault && !input.allowCrossAccount) {
        if (match.status === "mismatch") {
          throw new Error(
            `已阻止跨账号同步聊天记录：来源「${sourceLabel}」登录账号为 ${formatAccountBrief(sourceAccount)}，目标「${profile.name}」登录账号为 ${formatAccountBrief(targetAccount)}。如确需合并不同账号记录，请先勾选“强制允许跨账号同步”后再试。`
          );
        }
        throw new Error(
          `已阻止同步聊天记录：来源「${sourceLabel}」未能识别到登录账号，而目标「${profile.name}」已登录 ${formatAccountBrief(targetAccount)}。为防止混入未知账号的记录已默认拦截；如确认无误请勾选强制确认后再试。`
        );
      }
    }

    if (input.syncConfigAndSkills) {
      copiedItems.push(...(await inheritAntigravityConfigAndSkills(profile, sourceGemini)));
    }
    if (input.syncConversations) {
      const convRes = await syncAntigravityConversations(
        profile,
        sourceGemini,
        input.syncMode ?? "merge"
      );
      copiedItems.push(...convRes.copiedItems);
      syncedConversations = convRes.syncedConversations;
    }
  } else {
    let sourceCodex: string;
    if (input.sourceType === "profile") {
      const sourceProfileId = input.sourceProfileId?.trim();
      if (!sourceProfileId) {
        throw new Error("请先选择一个同为 Codex 引擎的来源配置。");
      }
      const src = await mustFindProfile(sourceProfileId);
      if (src.id === profile.id) {
        throw new Error("不能将配置同步到自身。");
      }
      if (src.engine !== "codex") {
        throw new Error(
          `已阻止跨软件同步：来源「${src.name}」属于 Antigravity，目标「${profile.name}」属于 Codex。`
        );
      }
      sourceCodex = src.paths.profileHome;
      sourceAccount = await detectProfileAccountIdentity(src);
      sourceLabel = src.name;
    } else {
      sourceCodex = getDefaultCodexHome();
      sourceAccount = await detectDefaultEngineAccountIdentity("codex");
      sourceLabel = "本机默认 Codex (~/.codex)";
    }

    if (
      path.resolve(sourceCodex).toLowerCase() ===
      path.resolve(profile.paths.profileHome).toLowerCase()
    ) {
      throw new Error("来源目录与目标目录相同，无需重复同步。");
    }
    await assertDirectoryMatchesEngine(sourceCodex, "codex");

    if (input.syncConversations) {
      const match = compareAccountIdentities(sourceAccount, targetAccount);
      if (!match.syncAllowedByDefault && !input.allowCrossAccount) {
        if (match.status === "mismatch") {
          throw new Error(
            `已阻止跨账号同步聊天记录：来源「${sourceLabel}」登录账号为 ${formatAccountBrief(sourceAccount)}，目标「${profile.name}」登录账号为 ${formatAccountBrief(targetAccount)}。如确需合并不同账号记录，请先勾选“强制允许跨账号同步”后再试。`
          );
        }
        throw new Error(
          `已阻止同步聊天记录：来源「${sourceLabel}」未能识别到登录账号，而目标「${profile.name}」已登录 ${formatAccountBrief(targetAccount)}。为防止混入未知账号的记录已默认拦截；如确认无误请勾选强制确认后再试。`
        );
      }
    }

    if (input.syncConfigAndSkills) {
      copiedItems.push(...(await inheritDefaultCodexResources(profile, sourceCodex)));
    }
    if (input.syncConversations) {
      const effectiveAccountFilter = targetAccount.accountId ?? sourceAccount.accountId;
      const convRes = await syncCodexSessionHistory(profile, sourceCodex, {
        mode: input.syncMode ?? "merge",
        targetAccountId: effectiveAccountFilter,
        allowCrossAccount: Boolean(input.allowCrossAccount)
      });
      copiedItems.push(...convRes.copiedItems);
      syncedConversations = convRes.syncedConversations;
      skippedForeignConversations = convRes.skippedForeignConversations;
    }
  }

  return {
    copiedItems,
    syncedConversations,
    skippedForeignConversations,
    sourceAccount,
    targetAccount
  };
}

function matchRank(status: SyncSourceCandidate["accountMatch"]): number {
  switch (status) {
    case "same":
      return 0;
    case "target_unassigned":
      return 1;
    case "unknown":
      return 2;
    case "source_unassigned":
      return 3;
    case "mismatch":
      return 4;
  }
}

export async function getProfileSyncInspection(
  profileId: string
): Promise<ProfileSyncInspection> {
  const profile = await mustFindProfile(profileId);
  const allActive = await listProfiles(false);
  const targetAccount = await detectProfileAccountIdentity(profile);
  const subDirName =
    profile.engine === "antigravity" ? getProfileAntigravityDataSubdirName(profile) : undefined;
  const targetConversationCount =
    profile.engine === "antigravity"
      ? await countAntigravityConversations(getProfileGeminiDir(profile), subDirName)
      : await countCodexSessions(profile.paths.profileHome);

  const candidates: SyncSourceCandidate[] = [];

  if (!(profile.engine === "antigravity" && profile.useDefaultHome)) {
    const defaultDir =
      profile.engine === "antigravity" ? getDefaultGeminiDir() : getDefaultCodexHome();
    const [defaultAccount, defaultCount] = await Promise.all([
      detectDefaultEngineAccountIdentity(
        profile.engine,
        profile.antigravityVariant ?? "antigravity_app"
      ),
      profile.engine === "antigravity"
        ? countAntigravityConversations(defaultDir, subDirName)
        : countCodexSessions(defaultDir)
    ]);
    const match = compareAccountIdentities(defaultAccount, targetAccount);
    candidates.push({
      id: "default",
      sourceType: "default",
      engine: profile.engine,
      ...(profile.antigravityVariant ? { antigravityVariant: profile.antigravityVariant } : {}),
      name:
        profile.engine === "antigravity"
          ? "本机默认 Antigravity 主窗口 (~/.gemini)"
          : "本机默认 Codex (~/.codex)",
      dataDir: defaultDir,
      conversationCount: defaultCount,
      account: defaultAccount,
      accountMatch: match.status,
      syncAllowedByDefault: match.syncAllowedByDefault,
      reason: match.reason
    });
  }

  const sameEnginePeers = allActive.filter(
    (p) => p.engine === profile.engine && p.id !== profile.id && p.status === "active"
  );

  for (const peer of sameEnginePeers) {
    const peerDir =
      peer.engine === "antigravity" ? getProfileGeminiDir(peer) : peer.paths.profileHome;
    const [peerAccount, peerCount] = await Promise.all([
      detectProfileAccountIdentity(peer),
      peer.engine === "antigravity"
        ? countAntigravityConversations(peerDir, getProfileAntigravityDataSubdirName(peer))
        : countCodexSessions(peerDir)
    ]);
    const match = compareAccountIdentities(peerAccount, targetAccount);
    candidates.push({
      id: peer.id,
      sourceType: "profile",
      sourceProfileId: peer.id,
      engine: peer.engine,
      ...(peer.antigravityVariant ? { antigravityVariant: peer.antigravityVariant } : {}),
      name: `${peer.name} (${peer.id})`,
      dataDir: peerDir,
      conversationCount: peerCount,
      account: peerAccount,
      accountMatch: match.status,
      syncAllowedByDefault: match.syncAllowedByDefault,
      reason: match.reason
    });
  }

  candidates.sort((a, b) => matchRank(a.accountMatch) - matchRank(b.accountMatch));

  return {
    profileId: profile.id,
    engine: profile.engine,
    targetAccount,
    targetConversationCount,
    sources: candidates
  };
}

export async function listEngineSyncSources(engine: EngineType): Promise<SyncSourceCandidate[]> {
  const allActive = await listProfiles(false);
  const blankTarget: AccountIdentitySummary = {
    engine,
    authKind: "unknown",
    accountId: null,
    email: null,
    displayName: null,
    label: null
  };

  const candidates: SyncSourceCandidate[] = [];
  const defaultDir = engine === "antigravity" ? getDefaultGeminiDir() : getDefaultCodexHome();
  const [defaultAccount, defaultCount] = await Promise.all([
    detectDefaultEngineAccountIdentity(engine, "antigravity_app"),
    engine === "antigravity"
      ? countAntigravityConversations(defaultDir, "antigravity")
      : countCodexSessions(defaultDir)
  ]);
  const defaultMatch = compareAccountIdentities(defaultAccount, blankTarget);
  candidates.push({
    id: "default",
    sourceType: "default",
    engine,
    name:
      engine === "antigravity"
        ? "本机默认 Antigravity 主窗口 (~/.gemini)"
        : "本机默认 Codex (~/.codex)",
    dataDir: defaultDir,
    conversationCount: defaultCount,
    account: defaultAccount,
    accountMatch: defaultMatch.status,
    syncAllowedByDefault: true,
    reason: defaultMatch.reason
  });

  for (const peer of allActive.filter((p) => p.engine === engine && p.status === "active")) {
    const peerDir =
      peer.engine === "antigravity" ? getProfileGeminiDir(peer) : peer.paths.profileHome;
    const [peerAccount, peerCount] = await Promise.all([
      detectProfileAccountIdentity(peer),
      peer.engine === "antigravity"
        ? countAntigravityConversations(peerDir, getProfileAntigravityDataSubdirName(peer))
        : countCodexSessions(peerDir)
    ]);
    const match = compareAccountIdentities(peerAccount, blankTarget);
    candidates.push({
      id: peer.id,
      sourceType: "profile",
      sourceProfileId: peer.id,
      engine: peer.engine,
      ...(peer.antigravityVariant ? { antigravityVariant: peer.antigravityVariant } : {}),
      name: `${peer.name} (${peer.id})`,
      dataDir: peerDir,
      conversationCount: peerCount,
      account: peerAccount,
      accountMatch: match.status,
      syncAllowedByDefault: true,
      reason: match.reason
    });
  }

  return candidates;
}

export async function getProfileStats(profileId: string): Promise<ProfileConversationStats> {
  const profile = await mustFindProfile(profileId);
  if (profile.engine === "antigravity") {
    const subDirName = getProfileAntigravityDataSubdirName(profile);
    const effectiveGeminiDir = getProfileGeminiDir(profile);
    const defaultGeminiDir = getDefaultGeminiDir();
    const [conversationCount, defaultConversationCount] = await Promise.all([
      countAntigravityConversations(effectiveGeminiDir, subDirName),
      countAntigravityConversations(defaultGeminiDir, subDirName)
    ]);
    return {
      profileId: profile.id,
      conversationCount,
      defaultConversationCount,
      effectiveDataDir: path.join(effectiveGeminiDir, subDirName),
      defaultDataDir: path.join(defaultGeminiDir, subDirName)
    };
  }

  const defaultCodex = getDefaultCodexHome();
  const [conversationCount, defaultConversationCount] = await Promise.all([
    countCodexSessions(profile.paths.profileHome),
    countCodexSessions(defaultCodex)
  ]);
  return {
    profileId: profile.id,
    conversationCount,
    defaultConversationCount,
    effectiveDataDir: profile.paths.profileHome,
    defaultDataDir: defaultCodex
  };
}

export async function listProfileBackups(profileId: string): Promise<ConfigBackupItem[]> {
  const profile = await mustFindProfile(profileId);
  return profile.engine === "antigravity"
    ? listAntigravityConfigBackups(profile)
    : listCodexConfigBackups(profile);
}

export async function restoreProfileBackup(input: {
  profileId: string;
  backupPath: string;
}): Promise<{ ok: boolean }> {
  const profile = await mustFindProfile(input.profileId);
  if (profile.engine === "antigravity") {
    await restoreAntigravityConfigBackup(profile, input.backupPath);
  } else {
    await restoreCodexConfigBackup(profile, input.backupPath);
  }
  return { ok: true };
}

export async function readProfileLaunchLog(profileId: string): Promise<string> {
  const profile = await mustFindProfile(profileId);
  const logFile = path.join(getProfileLogDir(profile), "desktop-launch.log");
  if (!(await pathExists(logFile))) {
    return "暂无启动日志记录。";
  }
  const content = await fs.readFile(logFile, "utf8");
  const lines = content.trim().split(/\r?\n/);
  return lines.slice(-120).join("\n");
}

export async function testSavedProfileProvider(input: {
  profileId: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}): Promise<ProviderTestResult> {
  const profile = await mustFindProfile(input.profileId);
  const apiKey = input.apiKey?.trim() || (await getProfileSecret(profile.id)) || undefined;
  if (profile.engine === "codex" && profile.auth.mode === "chatgpt_account") {
    const result = await testProviderConnection({ engine: profile.engine, authMode: profile.auth.mode });
    if (!result.ok && profile.paths.profileHome) {
      const executable = (await resolveCodexCliExecutable()).path ?? "codex";
      const quote = (value: string) => "'" + value.replace(/['‘’‚‛]/g, "''") + "'";
      result.deviceLoginCommand = [
        "$env:CODEX_HOME = " + quote(profile.paths.profileHome),
        "& " + quote(executable) + " login --device-auth"
      ].join("\n");
    }
    return result;
  }
  return testProviderConnection({
    engine: profile.engine,
    authMode: profile.auth.mode,
    baseUrl: input.baseUrl ?? profile.provider.baseUrl,
    apiKey,
    model: input.model ?? profile.provider.model,
    proxyUrl: profile.provider.proxyUrl
  });
}

export async function listSavedProfileModels(input: {
  profileId: string;
  baseUrl?: string;
  apiKey?: string;
}): Promise<ProviderModelsResult> {
  const profile = await mustFindProfile(input.profileId);
  const apiKey = input.apiKey?.trim() || (await getProfileSecret(profile.id)) || undefined;
  return fetchProviderModels({
    engine: profile.engine,
    authMode: profile.auth.mode,
    baseUrl: input.baseUrl ?? profile.provider.baseUrl,
    apiKey,
    model: profile.provider.model
  });
}

export async function migrateProfileStorage(
  profileId: string,
  customTargetRoot?: string
): Promise<{ profile: ProfileRecord; targetDir: string }> {
  const profile = await mustFindProfile(profileId);
  if (profile.useDefaultHome) {
    throw new Error("该配置已直接关联本机默认主窗口目录，无需执行隔离目录迁移。");
  }
  const runtime = await inspectProfilesRuntime([profile]);
  if (runtime[0]?.status === "running") {
    throw new Error("该配置实例正在运行中，请先停止该窗口后再执行跨盘迁移。");
  }

  const roots = await getEffectiveStorageRoots();
  const baseRoot =
    customTargetRoot?.trim() ||
    (profile.engine === "antigravity" ? roots.antigravityRoot : roots.codexRoot);

  const targetContainer = path.join(baseRoot, profile.id);
  const homeSubdir = profile.engine === "antigravity" ? "home" : "codex-home";
  const nextHome = path.join(targetContainer, homeSubdir);
  const nextUserData = path.join(targetContainer, "user-data");
  const nextExtensions =
    profile.engine === "antigravity" && profile.antigravityVariant === "antigravity_ide"
      ? path.join(targetContainer, "extensions")
      : undefined;

  const oldHome = profile.paths.profileHome;
  const oldUserData = profile.paths.userDataDir;
  const oldExtensions = profile.paths.extensionsDir;

  if (
    path.resolve(oldHome).toLowerCase() === path.resolve(nextHome).toLowerCase() &&
    path.resolve(oldUserData).toLowerCase() === path.resolve(nextUserData).toLowerCase()
  ) {
    return { profile, targetDir: targetContainer };
  }

  await ensureDir(targetContainer);

  if ((await pathExists(oldHome)) && path.resolve(oldHome) !== path.resolve(nextHome)) {
    await fs.cp(oldHome, nextHome, { recursive: true, force: true });
  } else {
    await ensureDir(nextHome);
  }

  if ((await pathExists(oldUserData)) && path.resolve(oldUserData) !== path.resolve(nextUserData)) {
    await fs.cp(oldUserData, nextUserData, { recursive: true, force: true });
  } else {
    await ensureDir(nextUserData);
  }

  if (nextExtensions && oldExtensions && (await pathExists(oldExtensions))) {
    await fs.cp(oldExtensions, nextExtensions, { recursive: true, force: true });
  }

  const updated = await updateProfilePathsRecord(profile.id, {
    profileHome: nextHome,
    userDataDir: nextUserData,
    ...(nextExtensions ? { extensionsDir: nextExtensions } : {})
  });
  await generateProfileLauncher(updated);

  // Clean up old C: drive directories after verified copy
  if (path.resolve(oldHome) !== path.resolve(nextHome)) {
    await fs.rm(oldHome, { recursive: true, force: true }).catch(() => undefined);
    await fs.rmdir(path.dirname(oldHome)).catch(() => undefined);
  }
  if (path.resolve(oldUserData) !== path.resolve(nextUserData)) {
    await fs.rm(oldUserData, { recursive: true, force: true }).catch(() => undefined);
    await fs.rmdir(path.dirname(oldUserData)).catch(() => undefined);
  }
  if (oldExtensions && nextExtensions && path.resolve(oldExtensions) !== path.resolve(nextExtensions)) {
    await fs.rm(oldExtensions, { recursive: true, force: true }).catch(() => undefined);
  }

  return { profile: updated, targetDir: targetContainer };
}

export async function softDeleteProfile(profileId: string): Promise<{ ok: boolean }> {
  await softDeleteProfileRecord(profileId);
  return { ok: true };
}

export async function restoreProfile(profileId: string): Promise<{ ok: boolean }> {
  await restoreProfileRecord(profileId);
  return { ok: true };
}

export async function permanentlyDeleteProfile(profileId: string): Promise<{ ok: boolean }> {
  const profile = await mustFindProfile(profileId);
  if (!profile.useDefaultHome) {
    await stopProfileProcesses(profile).catch(() => undefined);
  }
  await removeProfileRecord(profileId);
  await deleteProfileSecret(profileId);

  if (profile.engine === "antigravity" && !profile.useDefaultHome) {
    await clearAntigravityCredentialScope(profile.credentialScope);
  }

  // Never wipe native home / ~/.gemini / default AppData when deleting a default-bound profile
  const protectedDirs = new Set(
    [
      getRealHomeDir(),
      getDefaultGeminiDir(),
      getDefaultAntigravityUserDataDir("antigravity_app"),
      getDefaultAntigravityUserDataDir("antigravity_ide")
    ].map((d) => path.resolve(d).toLowerCase())
  );

  const safeRm = async (target: string | undefined) => {
    if (!target) return;
    const resolved = path.resolve(target).toLowerCase();
    if (protectedDirs.has(resolved)) return;
    await fs.rm(target, { recursive: true, force: true }).catch(() => undefined);
  };

  if (profile.useDefaultHome) {
    await safeRm(profile.paths.launcherPath);
    return { ok: true };
  }

  // Delete isolated directories (and parent <root>/<id> container if empty)
  const homeContainer = path.dirname(profile.paths.profileHome);
  const userDataContainer = path.dirname(profile.paths.userDataDir);
  await Promise.all([
    safeRm(profile.paths.profileHome),
    safeRm(profile.paths.userDataDir),
    safeRm(profile.paths.extensionsDir),
    safeRm(profile.paths.launcherPath)
  ]);
  await fs.rmdir(homeContainer).catch(() => undefined);
  await fs.rmdir(userDataContainer).catch(() => undefined);

  return { ok: true };
}

async function createLaunchLogger(profile: ProfileRecord) {
  const logDir = getProfileLogDir(profile);
  await ensureDir(logDir);
  const logPath = path.join(logDir, "desktop-launch.log");
  return async (message: string, details?: Record<string, unknown>) => {
    const line = `[${new Date().toISOString()}] ${message}${
      details ? ` ${JSON.stringify(details)}` : ""
    }\n`;
    await fs.appendFile(logPath, line, "utf8").catch(() => undefined);
  };
}
