import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PrewarmPolicy, PrewarmWeekday } from "../../src/shared/types.js";
import { managerLaunchCommand } from "./launcher.js";
import { APP_NAME, getRuntimePlatform } from "./paths.js";

const execFileAsync = promisify(execFile);

const WEEKDAY_XML_TAG: Record<PrewarmWeekday, string> = {
  MON: "Monday",
  TUE: "Tuesday",
  WED: "Wednesday",
  THU: "Thursday",
  FRI: "Friday",
  SAT: "Saturday",
  SUN: "Sunday"
};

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

function formatLocalDateYmd(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function buildPrewarmTaskName(policyId: string): string {
  const safe = policyId.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 48);
  return `AIMultiLauncher-Prewarm-${safe}`;
}

export function validatePrewarmSchedule(
  policy: Pick<PrewarmPolicy, "scheduleMode" | "weekdays" | "oneTimeDate" | "localTime">,
  now = new Date()
): string | null {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(policy.localTime)) {
    return "时间格式必须为 24 小时制 HH:mm（例如 07:00）。";
  }
  if (policy.scheduleMode === "weekly") {
    if (!policy.weekdays || policy.weekdays.length === 0) {
      return "每周重复模式至少需要选择一天。";
    }
    return null;
  }
  if (!policy.oneTimeDate || !/^\d{4}-\d{2}-\d{2}$/.test(policy.oneTimeDate)) {
    return "单次预热必须选择有效日期（YYYY-MM-DD）。";
  }
  const [y, m, d] = policy.oneTimeDate.split("-").map(Number);
  const [hh, mm] = policy.localTime.split(":").map(Number);
  const target = new Date(y, m - 1, d, hh, mm, 0, 0);
  if (Number.isNaN(target.getTime()) || target.getFullYear() !== y || target.getMonth() !== m - 1 || target.getDate() !== d) {
    return "所选单次日期无效。";
  }
  if (target.getTime() <= now.getTime() + 60_000) {
    return "单次预热时间必须至少晚于当前时间 1 分钟。";
  }
  return null;
}

export function buildWindowsTaskXml(options: {
  policy: Pick<
    PrewarmPolicy,
    "id" | "name" | "engine" | "scheduleMode" | "weekdays" | "oneTimeDate" | "localTime" | "wakeToRun"
  >;
  command: string;
  args: string[];
  now?: Date;
}): string {
  const { policy, command, args } = options;
  const now = options.now ?? new Date();
  const boundaryDate =
    policy.scheduleMode === "once" && policy.oneTimeDate
      ? policy.oneTimeDate
      : formatLocalDateYmd(now);
  const startBoundary = `${boundaryDate}T${policy.localTime}:00`;

  const triggerXml =
    policy.scheduleMode === "once"
      ? `    <TimeTrigger>
      <StartBoundary>${escapeXml(startBoundary)}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>`
      : `    <CalendarTrigger>
      <StartBoundary>${escapeXml(startBoundary)}</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByWeek>
        <DaysOfWeek>
${policy.weekdays
  .filter((d) => Boolean(WEEKDAY_XML_TAG[d]))
  .map((d) => `          <${WEEKDAY_XML_TAG[d]} />`)
  .join("\n")}
        </DaysOfWeek>
        <WeeksInterval>1</WeeksInterval>
      </ScheduleByWeek>
    </CalendarTrigger>`;

  const joinedArgs = args.map(quoteWinArg).join(" ");
  const description = `${APP_NAME} 5h window prewarm (${policy.engine}): ${policy.name}`;

  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${escapeXml(description)}</Description>
  </RegistrationInfo>
  <Triggers>
${triggerXml}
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
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>${policy.wakeToRun ? "true" : "false"}</WakeToRun>
    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>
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

export async function syncPolicySystemSchedule(
  policy: PrewarmPolicy,
  engineMasterEnabled: boolean
): Promise<ScheduleSyncResult> {
  const taskName = policy.taskName || buildPrewarmTaskName(policy.id);

  if (!engineMasterEnabled || !policy.enabled || policy.profileIds.length === 0) {
    await deleteWindowsScheduledTask(taskName);
    const reason = !engineMasterEnabled
      ? policy.engine === "antigravity"
        ? "Antigravity 预热总开关已关闭，系统计划任务已移除。"
        : "Codex 预热总开关已关闭，系统计划任务已移除。"
      : !policy.enabled
        ? "该预热规则已暂停，系统计划任务已移除。"
        : "尚未勾选目标账号，未创建计划任务。";
    return {
      taskName,
      schedulerState: "unscheduled",
      schedulerMessage: reason
    };
  }

  const validationError = validatePrewarmSchedule(policy);
  if (validationError) {
    return {
      taskName,
      schedulerState: "error",
      schedulerMessage: validationError
    };
  }

  if (getRuntimePlatform() !== "win32") {
    return {
      taskName,
      schedulerState: "error",
      schedulerMessage: "当前系统暂不支持 Windows 计划任务，请手动点击「立即预热」或配置系统 cron/launchd。"
    };
  }

  const manager = managerLaunchCommand();
  const xml = buildWindowsTaskXml({
    policy,
    command: manager.executablePath,
    args: [...manager.args, `--run-prewarm=${policy.id}`]
  });

  const tmpXml = path.join(
    os.tmpdir(),
    `ai-multi-launcher-task-${policy.id.replace(/[^a-zA-Z0-9_-]+/g, "_")}-${Date.now()}.xml`
  );

  try {
    // Windows Task Scheduler XML expects UTF-16LE with BOM
    const bom = Buffer.from([0xff, 0xfe]);
    const body = Buffer.from(xml, "utf16le");
    await fs.writeFile(tmpXml, Buffer.concat([bom, body]));

    const schtasks = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
    await execFileAsync(schtasks, ["/Create", "/TN", taskName, "/XML", tmpXml, "/F"], {
      timeout: 20_000,
      windowsHide: true
    });

    const schedDesc =
      policy.scheduleMode === "once"
        ? `单次 ${policy.oneTimeDate} ${policy.localTime}`
        : `每周 ${policy.weekdays.join(",")} ${policy.localTime}`;
    return {
      taskName,
      schedulerState: "scheduled",
      schedulerMessage: `已注册 Windows 计划任务（${schedDesc}${policy.wakeToRun ? " · 允许唤醒睡眠" : ""}）`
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
