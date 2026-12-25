import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { EngineAutoPrewarmConfig, EngineType } from "../../src/shared/types.js";
import { ensureDir } from "./fs-utils.js";
import { managerLaunchCommand } from "./launcher.js";
import { APP_NAME, getAppPaths, getRuntimePlatform } from "./paths.js";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function quoteWinArg(value: string): string {
  if (!value) return '""';
  if (!/[\s"&<>|^]/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

function powershellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function formatLocalDateTimeIso(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d}T${hh}:${mm}:00`;
}

/**
 * Decodes Windows console output buffers cleanly.
 * `schtasks.exe` outputs localized system-codepage text (e.g. GBK/CP936 on Chinese Windows),
 * which turns into replacement characters (\uFFFD) when blindly decoded as UTF-8.
 */
export function decodeWindowsConsoleOutput(input: Buffer | string | null | undefined): string {
  if (!input) return "";
  if (typeof input === "string") return input;
  const utf8 = new TextDecoder("utf-8").decode(input);
  if (!utf8.includes("\uFFFD")) {
    return utf8;
  }
  for (const encoding of ["gb18030", "gbk"]) {
    try {
      const decoded = new TextDecoder(encoding).decode(input);
      if (!decoded.includes("\uFFFD")) {
        return decoded;
      }
    } catch {
      // ICU encoding unavailable in this runtime; try next
    }
  }
  return utf8;
}

export function isAccessDeniedOutput(text: string): boolean {
  return /access is denied|拒绝访问|0x80070005|E_ACCESSDENIED/i.test(text);
}

export function isUserCancelledElevationOutput(text: string): boolean {
  return /canceled by the user|cancelled by the user|用户已取消|1223/i.test(text);
}

export function buildAutoPrewarmTaskName(engine: EngineType): string {
  return `AIMultiLauncher-AutoPrewarm-${engine}`;
}

export function isWithinActiveHours(
  config: Pick<EngineAutoPrewarmConfig, "activeHoursEnabled" | "activeStartTime" | "activeEndTime">,
  now = new Date()
): boolean {
  if (!config.activeHoursEnabled) {
    return true;
  }
  const parseMins = (hhmm: string): number | null => {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
    if (!match) return null;
    return Number(match[1]) * 60 + Number(match[2]);
  };
  const start = parseMins(config.activeStartTime);
  const end = parseMins(config.activeEndTime);
  if (start === null || end === null || start === end) {
    return true;
  }
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return cur >= start && cur <= end;
  }
  // Overnight window (e.g. 22:00 -> 06:00)
  return cur >= start || cur <= end;
}

function resolveDefaultWindowsUserId(): string | null {
  const user = process.env.USERNAME?.trim();
  if (!user) return null;
  const domain = process.env.USERDOMAIN?.trim();
  return domain ? `${domain}\\${user}` : user;
}

/**
 * Generates Windows Task Scheduler 1.2 XML for a repeating keep-alive sweep
 * that detects stalled 5-hour windows and activates them even when the manager is closed.
 */
export function buildWindowsAutoPrewarmTaskXml(options: {
  config: Pick<EngineAutoPrewarmConfig, "engine" | "intervalMinutes" | "wakeToRun">;
  command: string;
  args: string[];
  now?: Date;
  userId?: string | null;
}): string {
  const { config, command, args } = options;
  const startBoundary = formatLocalDateTimeIso(
    new Date((options.now ?? new Date()).getTime() + 60_000)
  );
  const joinedArgs = args.map(quoteWinArg).join(" ");
  const description = `${APP_NAME} automatic 5h window keep-alive (${config.engine}, every ${config.intervalMinutes}m)`;
  const userId = options.userId !== undefined ? options.userId : resolveDefaultWindowsUserId();
  const userIdTag = userId ? `\n      <UserId>${escapeXml(userId)}</UserId>` : "";

  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${escapeXml(description)}</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT${config.intervalMinutes}M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${escapeXml(startBoundary)}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">${userIdTag}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>${config.wakeToRun ? "true" : "false"}</WakeToRun>
    <ExecutionTimeLimit>PT15M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(command)}</Command>
      <Arguments>${escapeXml(joinedArgs)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

export interface SchtasksRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SchedulerRunnerDeps {
  runDirect?: (schtasksExe: string, args: string[]) => Promise<SchtasksRunResult>;
  runElevated?: (schtasksExe: string, args: string[]) => Promise<SchtasksRunResult>;
  allowElevation?: boolean;
}

function getSchtasksPath(): string {
  return path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
}

function getPowerShellPath(): string {
  return path.win32.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
}

async function execRawBuffer(
  executable: string,
  args: string[],
  timeoutMs = 20_000
): Promise<SchtasksRunResult> {
  return new Promise<SchtasksRunResult>((resolve) => {
    execFile(
      executable,
      args,
      { encoding: "buffer", timeout: timeoutMs, windowsHide: true },
      (err, stdoutBuf, stderrBuf) => {
        const stdout = decodeWindowsConsoleOutput(stdoutBuf);
        const stderr = decodeWindowsConsoleOutput(stderrBuf);
        if (!err) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const rawCode = (err as NodeJS.ErrnoException & { code?: number | string }).code;
        const exitCode = typeof rawCode === "number" ? rawCode : 1;
        resolve({
          exitCode,
          stdout,
          stderr: stderr || err.message || String(err)
        });
      }
    );
  });
}

async function defaultRunDirectSchtasks(
  schtasksExe: string,
  args: string[]
): Promise<SchtasksRunResult> {
  return execRawBuffer(schtasksExe, args, 20_000);
}

/**
 * Invokes Windows' official UAC ShellExecute "runas" verb via PowerShell Start-Process.
 * Necessary on Windows when the signed-in user belongs to BUILTIN\Administrators under UAC
 * Admin Approval Mode (Medium-IL split token), because Windows Task Scheduler rejects
 * non-elevated task registration for Administrator SIDs with E_ACCESSDENIED.
 */
async function defaultRunElevatedSchtasks(
  schtasksExe: string,
  args: string[]
): Promise<SchtasksRunResult> {
  const argArrayExpr = `@(${args.map(powershellLiteral).join(", ")})`;
  const script = `
$ErrorActionPreference = 'Stop'
$proc = Start-Process -FilePath ${powershellLiteral(schtasksExe)} -ArgumentList ${argArrayExpr} -Verb RunAs -WindowStyle Hidden -PassThru
$proc.WaitForExit()
exit $proc.ExitCode
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return execRawBuffer(
    getPowerShellPath(),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    60_000
  );
}

export interface ScheduleSyncResult {
  taskName: string;
  schedulerState: "unscheduled" | "scheduled" | "in_app_only" | "error";
  schedulerMessage: string;
}

export async function deleteWindowsScheduledTask(
  taskName: string,
  deps: SchedulerRunnerDeps = {}
): Promise<void> {
  if (getRuntimePlatform() !== "win32" || !taskName.trim()) {
    return;
  }
  const schtasks = getSchtasksPath();
  const runDirect = deps.runDirect ?? defaultRunDirectSchtasks;
  const runElevated = deps.runElevated ?? defaultRunElevatedSchtasks;
  const allowElevation = deps.allowElevation !== false;

  const args = ["/Delete", "/TN", taskName, "/F"];
  const directRes = await runDirect(schtasks, args).catch(() => ({
    exitCode: 1,
    stdout: "",
    stderr: ""
  }));
  if (directRes.exitCode === 0) return;

  const combined = `${directRes.stderr}\n${directRes.stdout}`;
  if (allowElevation && isAccessDeniedOutput(combined)) {
    await runElevated(schtasks, args).catch(() => undefined);
  }
}

export async function syncEngineAutoPrewarmSchedule(
  config: EngineAutoPrewarmConfig,
  deps: SchedulerRunnerDeps = {}
): Promise<ScheduleSyncResult> {
  const taskName = config.taskName || buildAutoPrewarmTaskName(config.engine);

  if (!config.enabled) {
    await deleteWindowsScheduledTask(taskName, deps);
    return {
      taskName,
      schedulerState: "unscheduled",
      schedulerMessage: "自动预热已关闭，后台巡检任务已移除。"
    };
  }

  if (getRuntimePlatform() !== "win32") {
    return {
      taskName,
      schedulerState: "in_app_only",
      schedulerMessage: `应用内自动巡检已生效：每 ${config.intervalMinutes} 分钟检查一次（保持管理器运行即可自动唤醒）。`
    };
  }

  const manager = managerLaunchCommand();
  const xml = buildWindowsAutoPrewarmTaskXml({
    config,
    command: manager.executablePath,
    args: [...manager.args, `--run-auto-prewarm=${config.engine}`]
  });

  const appDataDir = getAppPaths().appDataDir;
  await ensureDir(appDataDir);
  const tmpXml = path.join(
    appDataDir,
    `prewarm-task-${config.engine}-${Date.now()}.xml`
  );

  const schtasks = getSchtasksPath();
  const runDirect = deps.runDirect ?? defaultRunDirectSchtasks;
  const runElevated = deps.runElevated ?? defaultRunElevatedSchtasks;
  const allowElevation = deps.allowElevation !== false;
  const createArgs = ["/Create", "/TN", taskName, "/XML", tmpXml, "/F"];

  const hoursText = config.activeHoursEnabled
    ? `${config.activeStartTime}–${config.activeEndTime}`
    : "全天 24h";
  const scheduledOkMessage = `Windows 后台计划任务已生效：每 ${config.intervalMinutes} 分钟巡检一次（${hoursText}${config.wakeToRun ? " · 允许唤醒睡眠" : ""}，关闭管理器也会自动运行）`;

  try {
    const bom = Buffer.from([0xff, 0xfe]);
    const body = Buffer.from(xml, "utf16le");
    await fs.writeFile(tmpXml, Buffer.concat([bom, body]));

    const directRes = await runDirect(schtasks, createArgs);
    if (directRes.exitCode === 0) {
      return {
        taskName,
        schedulerState: "scheduled",
        schedulerMessage: scheduledOkMessage
      };
    }

    const directErr = `${directRes.stderr}\n${directRes.stdout}`.trim();
    if (isAccessDeniedOutput(directErr)) {
      if (allowElevation) {
        const elevatedRes = await runElevated(schtasks, createArgs);
        if (elevatedRes.exitCode === 0) {
          return {
            taskName,
            schedulerState: "scheduled",
            schedulerMessage: scheduledOkMessage
          };
        }
        const elevatedErr = `${elevatedRes.stderr}\n${elevatedRes.stdout}`.trim();
        if (isUserCancelledElevationOutput(elevatedErr)) {
          return {
            taskName,
            schedulerState: "in_app_only",
            schedulerMessage: `已改为应用内自动巡检（每 ${config.intervalMinutes} 分钟，开启管理器时运行）；如需关闭软件后也运行，请点击「注册后台任务」并允许管理员授权。`
          };
        }
        return {
          taskName,
          schedulerState: "in_app_only",
          schedulerMessage: `Windows 计划任务注册受限（${elevatedErr.split(/\r?\n/)[0]?.slice(0, 80) || "需要管理员权限"}），已自动启用应用内巡检（每 ${config.intervalMinutes} 分钟）。`
        };
      }

      return {
        taskName,
        schedulerState: "in_app_only",
        schedulerMessage: `当前管理员拆分令牌无法直接注册计划任务，已自动启用应用内巡检（每 ${config.intervalMinutes} 分钟）；点击「注册后台任务」可授权注册关软件后台任务。`
      };
    }

    const firstLine = directErr.split(/\r?\n/).find((l) => l.trim())?.trim() || `退出码 ${directRes.exitCode}`;
    return {
      taskName,
      schedulerState: "in_app_only",
      schedulerMessage: `计划任务注册未成功（${firstLine.slice(0, 120)}），已自动回退为应用内巡检（每 ${config.intervalMinutes} 分钟）。`
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      taskName,
      schedulerState: "in_app_only",
      schedulerMessage: `计划任务初始化异常（${msg.slice(0, 120)}），已自动启用应用内巡检。`
    };
  } finally {
    await fs.unlink(tmpXml).catch(() => undefined);
  }
}
