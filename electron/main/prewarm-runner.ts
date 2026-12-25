import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type {
  AntigravityQuotaGroup,
  PrewarmRunEntry,
  ProfileQuotaSnapshot,
  ProfileRecord
} from "../../src/shared/types.js";
import { readAntigravityProfileQuota } from "./antigravity-quota.js";
import {
  buildCliSpawnArgs,
  buildIsolatedAgyCliEnv,
  buildIsolatedCodexCliEnv,
  resolveAgyCliExecutable,
  resolveCodexCliExecutable
} from "./cli-resolver.js";
import { markCodexProfileWindowAnchored, readCodexProfileQuota } from "./codex-quota.js";
import { ensureDir } from "./fs-utils.js";
import {
  DEFAULT_PREWARM_MESSAGE,
  getCompactInstructionsFile,
  getPrewarmScratchCwd,
  writePrewarmRunLog
} from "./prewarm-store.js";

const COMPACT_INSTRUCTIONS_CONTENT =
  "You are a minimal acknowledgement endpoint. Reply with a single token and never call any tool or inspect files.";

export interface CodexPrewarmCommandOptions {
  model: string;
  reasoningEffort: "low" | "medium";
  message: string;
  cwd: string;
  compactInstructionsFile?: string | null;
}

/**
 * Builds minimal-token `codex exec` arguments.
 * Always passes `--ephemeral` so zero session files or SQLite history rows are created.
 */
export function buildCodexPrewarmArgs(options: CodexPrewarmCommandOptions): string[] {
  const args: string[] = [
    "exec",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--ephemeral",
    "--enable",
    "skip_host_skill_discovery",
    "--disable",
    "plugins",
    "--disable",
    "apps",
    "--disable",
    "hooks",
    "--disable",
    "browser_use",
    "--disable",
    "multi_agent",
    "--disable",
    "multi_agent_v2",
    "--sandbox",
    "read-only",
    "--model",
    options.model,
    "--config",
    `model_reasoning_effort="${options.reasoningEffort}"`
  ];

  if (options.compactInstructionsFile) {
    const tomlPath = options.compactInstructionsFile.replace(/\\/g, "/");
    args.push(
      "--config",
      `model_instructions_file="${tomlPath}"`,
      "--disable",
      "shell_tool",
      "--disable",
      "code_mode_host"
    );
  }

  args.push("--cd", options.cwd, "--json", options.message || DEFAULT_PREWARM_MESSAGE);
  return args;
}

export function buildAgyPrewarmArgs(options: {
  model: string;
  reasoningEffort: "low" | "medium";
  message: string;
}): string[] {
  return [
    "-p",
    options.message || DEFAULT_PREWARM_MESSAGE,
    "--model",
    options.model,
    "--effort",
    options.reasoningEffort,
    "--output-format",
    "json",
    "--print-timeout",
    "120s"
  ];
}

export interface ParsedTokenUsage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  conversationId?: string | null;
  replyPreview?: string | null;
}

export function parseCodexExecJsonOutput(stdout: string): ParsedTokenUsage {
  let inputTokens: number | null = null;
  let cachedInputTokens: number | null = null;
  let outputTokens: number | null = null;
  let replyPreview: string | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line) as {
        type?: string;
        usage?: {
          input_tokens?: number;
          cached_input_tokens?: number;
          output_tokens?: number;
        };
        item?: { type?: string; text?: string };
      };
      if (ev.usage && typeof ev.usage === "object") {
        if (typeof ev.usage.input_tokens === "number") inputTokens = ev.usage.input_tokens;
        if (typeof ev.usage.cached_input_tokens === "number") {
          cachedInputTokens = ev.usage.cached_input_tokens;
        }
        if (typeof ev.usage.output_tokens === "number") outputTokens = ev.usage.output_tokens;
      }
      if (ev.item?.type === "agent_message" && typeof ev.item.text === "string" && ev.item.text.trim()) {
        replyPreview = ev.item.text.trim().slice(0, 120);
      }
    } catch {
      // skip non-JSON lines
    }
  }

  return { inputTokens, cachedInputTokens, outputTokens, replyPreview };
}

export function parseAgyHeadlessJsonOutput(stdout: string): ParsedTokenUsage & {
  status: string | null;
  error: string | null;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      status: null,
      error: null,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      conversationId: null,
      replyPreview: null
    };
  }
  try {
    const startIdx = trimmed.indexOf("{");
    const parsed = JSON.parse(startIdx >= 0 ? trimmed.slice(startIdx) : trimmed) as {
      conversation_id?: string;
      status?: string;
      response?: string;
      error?: string;
      usage?: {
        input_tokens?: number;
        cache_read_tokens?: number;
        output_tokens?: number;
      };
    };
    return {
      status: typeof parsed.status === "string" ? parsed.status : null,
      error: typeof parsed.error === "string" ? parsed.error : null,
      conversationId: typeof parsed.conversation_id === "string" ? parsed.conversation_id : null,
      replyPreview: typeof parsed.response === "string" ? parsed.response.trim().slice(0, 120) : null,
      inputTokens: typeof parsed.usage?.input_tokens === "number" ? parsed.usage.input_tokens : null,
      cachedInputTokens:
        typeof parsed.usage?.cache_read_tokens === "number" ? parsed.usage.cache_read_tokens : null,
      outputTokens: typeof parsed.usage?.output_tokens === "number" ? parsed.usage.output_tokens : null
    };
  } catch {
    return {
      status: null,
      error: null,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      conversationId: null,
      replyPreview: trimmed.slice(0, 120)
    };
  }
}

export interface CommandExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CliExecutorFn = (
  executablePath: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number }
) => Promise<CommandExecutionResult>;

/**
 * Uses `spawn` with `stdio: ["ignore", "pipe", "pipe"]` so stdin immediately sees EOF.
 * CRITICAL: `execFile` leaves a piped stdin open, which causes `codex exec` to print
 * "Reading additional input from stdin..." and hang until timeout!
 */
export const defaultCliExecutor: CliExecutorFn = async (executablePath, args, options) => {
  const launch = buildCliSpawnArgs(executablePath, args);
  return new Promise<CommandExecutionResult>((resolve) => {
    const child = spawn(launch.command, launch.args, {
      env: options.env,
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    let settled = false;
    let stdout = "";
    let stderr = "";
    const maxBytes = 4 * 1024 * 1024;

    const finish = (result: CommandExecutionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({
        exitCode: 124,
        stdout,
        stderr: `${stderr}\nProcess timed out after ${options.timeoutMs}ms`.trim()
      });
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBytes) {
        stdout += chunk.toString("utf8");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBytes) {
        stderr += chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      finish({ exitCode: 1, stdout, stderr: err.message || String(err) });
    });

    child.on("close", (code) => {
      finish({ exitCode: typeof code === "number" ? code : 1, stdout, stderr });
    });
  });
};

export interface PrewarmRunnerDeps {
  executeCli?: CliExecutorFn;
  resolveCodexCli?: () => Promise<string | null>;
  resolveAgyCli?: () => Promise<string | null>;
  readCodexQuota?: (profile: ProfileRecord) => Promise<ProfileQuotaSnapshot>;
  readAgyQuota?: (profile: ProfileRecord) => Promise<ProfileQuotaSnapshot>;
  sleep?: (ms: number) => Promise<void>;
}

function shouldRetryWithoutCompactInstructions(stderr: string, stdout: string): boolean {
  const combined = `${stderr}\n${stdout}`;
  return /instructions|model_instructions_file|invalid|unknown feature|shell_tool|code_mode_host|400/i.test(
    combined
  );
}

async function ensureCompactInstructionsFile(): Promise<string> {
  const filePath = getCompactInstructionsFile();
  await ensureDir(getPrewarmScratchCwd());
  await fs.writeFile(filePath, COMPACT_INSTRUCTIONS_CONTENT, "utf8");
  return filePath;
}

export interface CodexPrewarmTaskSpec {
  id: string;
  name: string;
  model: string;
  reasoningEffort: "low" | "medium";
  message: string;
  skipIfActive: boolean;
  compactSystemPrompt: boolean;
}

export async function runCodexProfilePrewarm(
  profile: ProfileRecord,
  policy: CodexPrewarmTaskSpec,
  deps: PrewarmRunnerDeps = {}
): Promise<{ run: PrewarmRunEntry; latestQuota: ProfileQuotaSnapshot }> {
  const startedAt = new Date().toISOString();
  const executeCli = deps.executeCli ?? defaultCliExecutor;
  const readQuota = deps.readCodexQuota ?? ((p) => readCodexProfileQuota(p));
  const resolveCli =
    deps.resolveCodexCli ?? (async () => (await resolveCodexCliExecutable()).path);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const beforeQuota = await readQuota(profile);
  const before5h = beforeQuota.windows.find((w) => w.kind === "five_hour") ?? null;
  const beforeWeekly = beforeQuota.windows.find((w) => w.kind === "weekly") ?? null;

  if (profile.auth.mode !== "chatgpt_account") {
    return {
      latestQuota: beforeQuota,
      run: {
        id: randomUUID(),
        policyId: policy.id,
        policyName: policy.name,
        profileId: profile.id,
        profileName: profile.name,
        engine: "codex",
        groupId: "codex",
        model: policy.model,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "skipped_unsupported",
        beforeUsedPercent: before5h?.usedPercent ?? null,
        message: "非 ChatGPT 账号模式，已跳过 5h 预热。"
      }
    };
  }

  if (beforeQuota.available && !beforeQuota.supportsFiveHourPrewarm) {
    return {
      latestQuota: beforeQuota,
      run: {
        id: randomUUID(),
        policyId: policy.id,
        policyName: policy.name,
        profileId: profile.id,
        profileName: profile.name,
        engine: "codex",
        groupId: "codex",
        model: policy.model,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "skipped_unsupported",
        beforeUsedPercent: null,
        message: beforeQuota.reason || "当前套餐无 5 小时窗口（例如 Free 30 天窗口），已自动跳过。"
      }
    };
  }

  if (
    beforeQuota.ordinaryUsageAllowed === false ||
    (beforeWeekly && beforeWeekly.remainingPercent !== null && beforeWeekly.remainingPercent <= 0)
  ) {
    return {
      latestQuota: beforeQuota,
      run: {
        id: randomUUID(),
        policyId: policy.id,
        policyName: policy.name,
        profileId: profile.id,
        profileName: profile.name,
        engine: "codex",
        groupId: "codex",
        model: policy.model,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "skipped_weekly_exhausted",
        beforeUsedPercent: before5h?.usedPercent ?? null,
        afterUsedPercent: before5h?.usedPercent ?? null,
        afterResetsAt: before5h?.resetsAt ?? null,
        message: "本周额度已耗尽或账号暂不可用，已自动跳过预热。"
      }
    };
  }

  if (policy.skipIfActive && beforeQuota.hasActiveFiveHourWindow) {
    return {
      latestQuota: beforeQuota,
      run: {
        id: randomUUID(),
        policyId: policy.id,
        policyName: policy.name,
        profileId: profile.id,
        profileName: profile.name,
        engine: "codex",
        groupId: "codex",
        model: policy.model,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "skipped_active",
        beforeUsedPercent: before5h?.usedPercent ?? null,
        afterUsedPercent: before5h?.usedPercent ?? null,
        afterResetsAt: before5h?.resetsAt ?? null,
        message: `当前 5h 窗口已在计时（剩余 ${before5h?.remainingPercent ?? 100}%），无需重复预热，已跳过。`
      }
    };
  }

  const codexExe = await resolveCli();
  if (!codexExe) {
    return {
      latestQuota: beforeQuota,
      run: {
        id: randomUUID(),
        policyId: policy.id,
        policyName: policy.name,
        profileId: profile.id,
        profileName: profile.name,
        engine: "codex",
        groupId: "codex",
        model: policy.model,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "failed",
        message: "未找到本机 codex CLI 可执行文件，无法执行预热。"
      }
    };
  }

  const cwd = getPrewarmScratchCwd();
  await ensureDir(cwd);
  const env = buildIsolatedCodexCliEnv(profile);

  let usedCompact = Boolean(policy.compactSystemPrompt);
  let fallbackUsed = false;
  const compactFile = usedCompact ? await ensureCompactInstructionsFile() : null;

  let args = buildCodexPrewarmArgs({
    model: policy.model,
    reasoningEffort: policy.reasoningEffort,
    message: policy.message,
    cwd,
    compactInstructionsFile: compactFile
  });

  let execRes = await executeCli(codexExe, args, { env, cwd, timeoutMs: 180_000 });

  if (
    execRes.exitCode !== 0 &&
    usedCompact &&
    shouldRetryWithoutCompactInstructions(execRes.stderr, execRes.stdout)
  ) {
    fallbackUsed = true;
    usedCompact = false;
    args = buildCodexPrewarmArgs({
      model: policy.model,
      reasoningEffort: policy.reasoningEffort,
      message: policy.message,
      cwd,
      compactInstructionsFile: null
    });
    execRes = await executeCli(codexExe, args, { env, cwd, timeoutMs: 180_000 });
  }

  await writePrewarmRunLog(
    `codex-${profile.id}`,
    `policy=${policy.id} model=${policy.model} compact=${usedCompact} fallback=${fallbackUsed} exit=${execRes.exitCode}\nSTDOUT:\n${execRes.stdout}\nSTDERR:\n${execRes.stderr}`
  );

  if (execRes.exitCode !== 0) {
    const errPreview = (execRes.stderr || execRes.stdout || `exit code ${execRes.exitCode}`)
      .trim()
      .split(/\r?\n/)
      .slice(-3)
      .join(" | ")
      .slice(0, 240);
    return {
      latestQuota: beforeQuota,
      run: {
        id: randomUUID(),
        policyId: policy.id,
        policyName: policy.name,
        profileId: profile.id,
        profileName: profile.name,
        engine: "codex",
        groupId: "codex",
        model: policy.model,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "failed",
        usedCompactInstructions: usedCompact,
        fallbackToDefaultInstructions: fallbackUsed,
        beforeUsedPercent: before5h?.usedPercent ?? null,
        message: `Codex 预热失败：${errPreview}`
      }
    };
  }

  const usage = parseCodexExecJsonOutput(execRes.stdout);
  // Brief pause before post-check so a locked resetsAt can be verified cleanly
  await sleep(2_500);
  const afterQuota = await readQuota(profile);
  const after5h = afterQuota.windows.find((w) => w.kind === "five_hour") ?? null;
  if (after5h?.resetsAt) {
    const resetEpoch = Math.floor(Date.parse(after5h.resetsAt) / 1000);
    if (Number.isFinite(resetEpoch) && resetEpoch > 0) {
      markCodexProfileWindowAnchored(profile.id, resetEpoch);
      after5h.active = true;
      afterQuota.hasActiveFiveHourWindow = true;
    }
  }

  const tokenNote =
    usage.inputTokens !== null
      ? `in=${usage.inputTokens}${usage.cachedInputTokens !== null ? `(cache ${usage.cachedInputTokens})` : ""}, out=${usage.outputTokens ?? 0}`
      : "ephemeral 完成";

  return {
    latestQuota: afterQuota,
    run: {
      id: randomUUID(),
      policyId: policy.id,
      policyName: policy.name,
      profileId: profile.id,
      profileName: profile.name,
      engine: "codex",
      groupId: "codex",
      model: policy.model,
      startedAt,
      finishedAt: new Date().toISOString(),
      outcome: "sent",
      usedCompactInstructions: usedCompact,
      fallbackToDefaultInstructions: fallbackUsed,
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      outputTokens: usage.outputTokens,
      beforeUsedPercent: before5h?.usedPercent ?? null,
      afterUsedPercent: after5h?.usedPercent ?? null,
      afterResetsAt: after5h?.resetsAt ?? null,
      message: `预热成功（--ephemeral 无历史落盘 · ${tokenNote}${fallbackUsed ? " · 精简模板已自动回退" : ""}）`
    }
  };
}

export interface AntigravityPrewarmTaskSpec {
  id: string;
  name: string;
  reasoningEffort: "low" | "medium";
  message: string;
  skipIfActive: boolean;
  antigravityGroups?: AntigravityQuotaGroup[];
  antigravityModels?: {
    gemini?: string;
    claude_gpt?: string;
  };
  autoCleanSession: boolean;
}

export async function runAntigravityProfilePrewarm(
  profile: ProfileRecord,
  policy: AntigravityPrewarmTaskSpec,
  deps: PrewarmRunnerDeps = {}
): Promise<{ runs: PrewarmRunEntry[]; latestQuota: ProfileQuotaSnapshot }> {
  const executeCli = deps.executeCli ?? defaultCliExecutor;
  const readQuota = deps.readAgyQuota ?? ((p) => readAntigravityProfileQuota(p));
  const resolveCli = deps.resolveAgyCli ?? (async () => (await resolveAgyCliExecutable()).path);
  const groups: AntigravityQuotaGroup[] = policy.antigravityGroups?.length
    ? policy.antigravityGroups
    : ["gemini"];

  const beforeQuota = await readQuota(profile);
  const agyExe = await resolveCli();

  if (profile.auth.mode !== "google_account") {
    return {
      latestQuota: beforeQuota,
      runs: [
        {
          id: randomUUID(),
          policyId: policy.id,
          policyName: policy.name,
          profileId: profile.id,
          profileName: profile.name,
          engine: "antigravity",
          groupId: groups[0],
          model: "",
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          outcome: "skipped_unsupported",
          message: "非 Google 账号登录模式，已跳过 Antigravity 预热。"
        }
      ]
    };
  }

  if (!agyExe) {
    return {
      latestQuota: beforeQuota,
      runs: [
        {
          id: randomUUID(),
          policyId: policy.id,
          policyName: policy.name,
          profileId: profile.id,
          profileName: profile.name,
          engine: "antigravity",
          groupId: groups[0],
          model: "",
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          outcome: "failed",
          message: "未检测到官方 Antigravity CLI (agy)，请先安装 agy CLI。"
        }
      ]
    };
  }

  const cwd = getPrewarmScratchCwd();
  await ensureDir(cwd);
  const env = buildIsolatedAgyCliEnv(profile);
  const runs: PrewarmRunEntry[] = [];

  for (const groupId of groups) {
    const startedAt = new Date().toISOString();
    const model =
      groupId === "claude_gpt"
        ? policy.antigravityModels?.claude_gpt?.trim() || "claude-sonnet-5.5"
        : policy.antigravityModels?.gemini?.trim() || "gemini-helium-low";

    const groupWindow = beforeQuota.windows.find(
      (w) => w.kind === "five_hour" && w.groupId === groupId
    );

    if (beforeQuota.available && !beforeQuota.supportsFiveHourPrewarm) {
      runs.push({
        id: randomUUID(),
        policyId: policy.id,
        policyName: policy.name,
        profileId: profile.id,
        profileName: profile.name,
        engine: "antigravity",
        groupId,
        model,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "skipped_unsupported",
        message: "当前账号无 5 小时窗口（如 Free / Plus 每周配额），已自动跳过。"
      });
      continue;
    }

    if (policy.skipIfActive && groupWindow?.active) {
      runs.push({
        id: randomUUID(),
        policyId: policy.id,
        policyName: policy.name,
        profileId: profile.id,
        profileName: profile.name,
        engine: "antigravity",
        groupId,
        model,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "skipped_active",
        beforeUsedPercent: groupWindow.usedPercent,
        afterUsedPercent: groupWindow.usedPercent,
        afterResetsAt: groupWindow.resetsAt,
        message: `${groupWindow.groupName} 5h 窗口已在计时（已用 ${groupWindow.usedPercent ?? 0}%），已跳过。`
      });
      continue;
    }

    const args = buildAgyPrewarmArgs({
      model,
      reasoningEffort: policy.reasoningEffort,
      message: policy.message
    });
    const execRes = await executeCli(agyExe, args, { env, cwd, timeoutMs: 150_000 });
    const parsed = parseAgyHeadlessJsonOutput(execRes.stdout);

    let cleanedConversationId: string | null = null;
    if (policy.autoCleanSession !== false && parsed.conversationId) {
      const cleanRes = await executeCli(
        agyExe,
        ["conversations", "clean", parsed.conversationId, "--yes"],
        { env, cwd, timeoutMs: 30_000 }
      );
      if (cleanRes.exitCode === 0) {
        cleanedConversationId = parsed.conversationId;
      }
    }

    await writePrewarmRunLog(
      `antigravity-${profile.id}-${groupId}`,
      `policy=${policy.id} model=${model} exit=${execRes.exitCode} cleaned=${cleanedConversationId ?? "none"}\nSTDOUT:\n${execRes.stdout}\nSTDERR:\n${execRes.stderr}`
    );

    if (execRes.exitCode !== 0 || parsed.status === "ERROR") {
      runs.push({
        id: randomUUID(),
        policyId: policy.id,
        policyName: policy.name,
        profileId: profile.id,
        profileName: profile.name,
        engine: "antigravity",
        groupId,
        model,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome: "failed",
        cleanedConversationId,
        beforeUsedPercent: groupWindow?.usedPercent ?? null,
        message: `Antigravity 预热失败：${(parsed.error || execRes.stderr || `exit ${execRes.exitCode}`).slice(0, 200)}`
      });
      continue;
    }

    runs.push({
      id: randomUUID(),
      policyId: policy.id,
      policyName: policy.name,
      profileId: profile.id,
      profileName: profile.name,
      engine: "antigravity",
      groupId,
      model,
      startedAt,
      finishedAt: new Date().toISOString(),
      outcome: "sent",
      cleanedConversationId,
      inputTokens: parsed.inputTokens,
      cachedInputTokens: parsed.cachedInputTokens,
      outputTokens: parsed.outputTokens,
      beforeUsedPercent: groupWindow?.usedPercent ?? null,
      message: `预热成功${cleanedConversationId ? "（已自动清理临时会话）" : ""}`
    });
  }

  const afterQuota = await readQuota(profile);
  for (const run of runs) {
    if (run.outcome === "sent") {
      const w = afterQuota.windows.find(
        (item) => item.kind === "five_hour" && item.groupId === run.groupId
      );
      if (w) {
        run.afterUsedPercent = w.usedPercent;
        run.afterResetsAt = w.resetsAt;
      }
    }
  }

  return { runs, latestQuota: afterQuota };
}
