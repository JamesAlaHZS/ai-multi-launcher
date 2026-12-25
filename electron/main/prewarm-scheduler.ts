import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { EngineAutoPrewarmConfig, EngineType } from "../../src/shared/types.js";
import { managerLaunchCommand } from "./launcher.js";
import { APP_NAME, getRuntimePlatform } from "./paths.js";

const execFileAsync = promisify(execFile);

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

function formatLocalDateTimeIso(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d}T${hh}:${mm}:00`;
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

/**
 * Generates Windows Task Scheduler 1.2 XML for a repeating keep-alive sweep
 * that detects stalled 5-hour windows and activates them even when the manager is closed.
 */
export function buildWindowsAutoPrewarmTaskXml(options: {
  config: Pick<EngineAutoPrewarmConfig, "engine" | "intervalMinutes" | "wakeToRun">;
  command: string;
  args: string[];
  now?: Date;
}): string {
  const { config, command, args } = options;
  const startBoundary = formatLocalDateTimeIso(
    new Date((options.now ?? new Date()).getTime() + 60_000)
  );
  const joinedArgs = args.map(quoteWinArg).join(" ");
  const description = `${APP_NAME} automatic 5h window keep-alive (${config.engine}, every ${config.intervalMinutes}m)`;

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
    <Principal id="Author">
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
    <RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>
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

export interface ScheduleSyncResult {
  taskName: string;
  schedulerState: "unscheduled" | "scheduled" | "error";
  schedulerMessage: string;
}

export async function deleteWindowsScheduledTask(taskName: string): Promise<void> {
  if (getRuntimePlatform() !== "win32" || !taskName.trim()) {
    return;
  }
  const schtasks = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
  await execFileAsync(schtasks, ["/Delete", "/TN", taskName, "/F"], {
    timeout: 15_000,
    windowsHide: true
  }).catch(() => undefined);
}

export async function syncEngineAutoPrewarmSchedule(
  config: EngineAutoPrewarmConfig
): Promise<ScheduleSyncResult> {
  const taskName = config.taskName || buildAutoPrewarmTaskName(config.engine);

  if (!config.enabled) {
    await deleteWindowsScheduledTask(taskName);
    return {
      taskName,
      schedulerState: "unscheduled",
      schedulerMessage: "自动预热已关闭，后台巡检任务已移除。"
    };
  }

  if (getRuntimePlatform() !== "win32") {
    return {
      taskName,
      schedulerState: "error",
      schedulerMessage: "当前系统暂不支持 Windows 计划任务，应用开启时将通过内置定时器自动巡检。"
    };
  }

  const manager = managerLaunchCommand();
  const xml = buildWindowsAutoPrewarmTaskXml({
    config,
    command: manager.executablePath,
    args: [...manager.args, `--run-auto-prewarm=${config.engine}`]
  });

  const tmpXml = path.join(
    os.tmpdir(),
    `ai-multi-launcher-autoprewarm-${config.engine}-${Date.now()}.xml`
  );

  try {
    const bom = Buffer.from([0xff, 0xfe]);
    const body = Buffer.from(xml, "utf16le");
    await fs.writeFile(tmpXml, Buffer.concat([bom, body]));

    const schtasks = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
    await execFileAsync(schtasks, ["/Create", "/TN", taskName, "/XML", tmpXml, "/F"], {
      timeout: 20_000,
      windowsHide: true
    });

    const hoursText = config.activeHoursEnabled
      ? `${config.activeStartTime}–${config.activeEndTime}`
      : "全天 24h";
    return {
      taskName,
      schedulerState: "scheduled",
      schedulerMessage: `后台自动巡检已生效：每 ${config.intervalMinutes} 分钟检查一次（${hoursText}${config.wakeToRun ? " · 允许唤醒睡眠" : ""}）`
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      taskName,
      schedulerState: "error",
      schedulerMessage: `注册 Windows 计划任务失败：${msg.slice(0, 220)}`
    };
  } finally {
    await fs.unlink(tmpXml).catch(() => undefined);
  }
}
