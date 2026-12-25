import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAgyUsageJson } from "../electron/main/antigravity-quota.js";
import {
  isCodexFiveHourWindowActive,
  readCodexModelsCatalog,
  readCodexProfileQuota
} from "../electron/main/codex-quota.js";
import {
  buildCodexPrewarmArgs,
  runAntigravityProfilePrewarm,
  runCodexProfilePrewarm
} from "../electron/main/prewarm-runner.js";
import {
  buildWindowsTaskXml,
  validatePrewarmSchedule
} from "../electron/main/prewarm-scheduler.js";
import { loadPrewarmState } from "../electron/main/prewarm-store.js";
import { createProfile } from "../electron/main/profile-service.js";
import type { ProfileQuotaSnapshot } from "../src/shared/types.js";

describe("Quota Guard & 5h Window Prewarm", () => {
  let tempHome = "";

  beforeEach(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "quota-prewarm-test-"));
    process.env.MULTI_LAUNCHER_HOME_OVERRIDE = tempHome;
    process.env.MULTI_LAUNCHER_PLATFORM_OVERRIDE = "win32";
  });

  afterEach(async () => {
    delete process.env.MULTI_LAUNCHER_HOME_OVERRIDE;
    delete process.env.MULTI_LAUNCHER_PLATFORM_OVERRIDE;
    if (tempHome) {
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  it("distinguishes idle placeholder resetsAt (now+5h, 0%) from an actively ticking 5h window", () => {
    const nowMs = Date.UTC(2026, 11, 25, 10, 0, 0);
    const nowSec = Math.floor(nowMs / 1000);

    // Idle: 0% used and resetsAt === now + 5h placeholder
    expect(
      isCodexFiveHourWindowActive(
        { usedPercent: 0, windowMinutes: 300, resetsAtEpochSec: nowSec + 18_000 },
        nowMs
      )
    ).toBe(false);

    // Active: 0% used (tiny prewarm) but resetsAt is strictly ticking down (now + 4h 50m)
    expect(
      isCodexFiveHourWindowActive(
        { usedPercent: 0, windowMinutes: 300, resetsAtEpochSec: nowSec + 17_400 },
        nowMs
      )
    ).toBe(true);

    // Active: usedPercent > 0
    expect(
      isCodexFiveHourWindowActive(
        { usedPercent: 18, windowMinutes: 300, resetsAtEpochSec: nowSec + 14_000 },
        nowMs
      )
    ).toBe(true);

    // Free 30-day window is never a 5h window
    expect(
      isCodexFiveHourWindowActive(
        { usedPercent: 5, windowMinutes: 43200, resetsAtEpochSec: nowSec + 86_400 },
        nowMs
      )
    ).toBe(false);
  });

  it("ignores trailing limit_id='premium' (primary=null) and reads the real limit_id='codex' 300m window", async () => {
    const { profile } = await createProfile({
      name: "Plus Account",
      engine: "codex",
      authMode: "chatgpt_account",
      inheritDefaultConfig: false,
      provider: { displayName: "OpenAI", model: "gpt-6-luna" }
    });

    const nowMs = Date.UTC(2026, 11, 25, 10, 0, 0);
    const resetsAtSec = Math.floor(nowMs / 1000) + 7200;
    const sessDir = path.join(profile.paths.profileHome, "sessions", "2026", "12", "25");
    await fs.mkdir(sessDir, { recursive: true });
    await fs.writeFile(
      path.join(sessDir, "rollout-2026-12-25T10-00-00-11111111-1111-1111-1111-111111111111.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-12-25T09:59:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              plan_type: "plus",
              primary: { used_percent: 42, window_minutes: 300, resets_at: resetsAtSec },
              secondary: { used_percent: 65, window_minutes: 10080, resets_at: resetsAtSec + 86400 }
            }
          }
        }),
        JSON.stringify({
          timestamp: "2026-12-25T09:59:01.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "premium",
              plan_type: "plus",
              primary: null,
              secondary: null
            }
          }
        })
      ].join("\n"),
      "utf8"
    );

    const quota = await readCodexProfileQuota(profile, { skipLiveRpc: true, nowMs });
    expect(quota.available).toBe(true);
    expect(quota.source).toBe("codex_rollout");
    expect(quota.planType).toBe("plus");
    expect(quota.supportsFiveHourPrewarm).toBe(true);
    expect(quota.hasActiveFiveHourWindow).toBe(true);
    expect(quota.windows).toHaveLength(2);
    expect(quota.windows[0].usedPercent).toBe(42);
    expect(quota.windows[0].windowMinutes).toBe(300);
  });

  it("dynamically recommends non-legacy gpt-6-luna over legacy gpt-5.6-luna from models_cache.json", async () => {
    const codexHome = path.join(tempHome, "codex-catalog");
    await fs.mkdir(codexHome, { recursive: true });
    await fs.writeFile(
      path.join(codexHome, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.3-astra",
            display_name: "GPT-6.3-Astra",
            description: "Most capable flagship model.",
            visibility: "list",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }]
          },
          {
            slug: "gpt-6-luna",
            display_name: "GPT-6-Luna",
            description: "Fast and affordable model for easier tasks.",
            visibility: "list",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }]
          },
          {
            slug: "gpt-5.6-luna",
            display_name: "GPT-5.6-Luna",
            description: "Legacy fast model for simpler tasks.",
            visibility: "list",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }]
          }
        ]
      }),
      "utf8"
    );

    const catalog = await readCodexModelsCatalog([codexHome]);
    expect(catalog.recommendedModel).toBe("gpt-6-luna");
    expect(catalog.models.find((m) => m.slug === "gpt-5.6-luna")?.isLegacy).toBe(true);
    expect(catalog.models.find((m) => m.slug === "gpt-6-luna")?.isLegacy).toBe(false);
  });

  it("parses Antigravity agy usage --json across Gemini and Claude/GPT model groups", () => {
    const nowMs = Date.UTC(2026, 11, 25, 10, 0, 0);
    const json = JSON.stringify({
      plan: "Google AI Pro",
      quotas: [
        {
          model_group: "Gemini models",
          limit_type: "5-hour",
          remaining_percent: 82,
          resets_at: new Date(nowMs + 3 * 3600_000).toISOString()
        },
        {
          model_group: "Claude and GPT models",
          limit_type: "5-hour",
          remaining_percent: 100,
          resets_at: new Date(nowMs + 5 * 3600_000).toISOString()
        },
        {
          model_group: "Gemini models",
          limit_type: "weekly",
          remaining_percent: 60,
          resets_at: new Date(nowMs + 4 * 86400_000).toISOString()
        }
      ]
    });

    const parsed = parseAgyUsageJson(json, nowMs);
    expect(parsed.planType).toBe("Google AI Pro");
    expect(parsed.windows).toHaveLength(3);
    const gemini5h = parsed.windows.find((w) => w.groupId === "gemini" && w.kind === "five_hour");
    const claude5h = parsed.windows.find((w) => w.groupId === "claude_gpt" && w.kind === "five_hour");
    expect(gemini5h?.usedPercent).toBe(18);
    expect(gemini5h?.active).toBe(true);
    expect(claude5h?.usedPercent).toBe(0);
    expect(claude5h?.active).toBe(false);
  });

  it("builds valid Windows Task Scheduler XML with WakeToRun and headless --run-prewarm arg", () => {
    const weeklyXml = buildWindowsTaskXml({
      policy: {
        id: "pol-1",
        name: "Morning Prewarm",
        engine: "codex",
        scheduleMode: "weekly",
        weekdays: ["MON", "WED", "FRI"],
        localTime: "07:00",
        wakeToRun: true
      },
      command: "F:\\CODEX-MULTI\\AI Multi Launcher\\AI Multi Launcher.exe",
      args: ["--run-prewarm=pol-1"],
      now: new Date(2026, 11, 25, 8, 0, 0)
    });

    expect(weeklyXml).toContain("<CalendarTrigger>");
    expect(weeklyXml).toContain("<Monday />");
    expect(weeklyXml).toContain("<Wednesday />");
    expect(weeklyXml).toContain("<Friday />");
    expect(weeklyXml).toContain("<WakeToRun>true</WakeToRun>");
    expect(weeklyXml).toContain("<StartWhenAvailable>false</StartWhenAvailable>");
    expect(weeklyXml).toContain("--run-prewarm=pol-1");

    const pastError = validatePrewarmSchedule(
      { scheduleMode: "once", weekdays: [], oneTimeDate: "2026-12-24", localTime: "07:00" },
      new Date(2026, 11, 25, 10, 0, 0)
    );
    expect(pastError).toBeTruthy();
  });

  it("always uses --ephemeral for Codex prewarm, falls back if compact instructions are rejected, and skips active/Free accounts", async () => {
    const { profile } = await createProfile({
      name: "James",
      engine: "codex",
      authMode: "chatgpt_account",
      inheritDefaultConfig: false,
      provider: { displayName: "OpenAI", model: "gpt-6-luna" }
    });

    const argsWithCompact = buildCodexPrewarmArgs({
      model: "gpt-6-luna",
      reasoningEffort: "low",
      message: "只回复1",
      cwd: tempHome,
      compactInstructionsFile: path.join(tempHome, "tiny.md")
    });
    expect(argsWithCompact).toContain("--ephemeral");
    expect(argsWithCompact).toContain("--ignore-user-config");
    expect(argsWithCompact.some((a) => a.startsWith("model_instructions_file="))).toBe(true);

    const idleQuota: ProfileQuotaSnapshot = {
      profileId: profile.id,
      profileName: profile.name,
      engine: "codex",
      authMode: "chatgpt_account",
      accountEmail: "test@example.com",
      accountLabel: "test@example.com",
      available: true,
      source: "codex_app_server",
      planType: "plus",
      ordinaryUsageAllowed: true,
      resetCreditsAvailable: 0,
      supportsFiveHourPrewarm: true,
      hasActiveFiveHourWindow: false,
      observedAt: new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      windows: [
        {
          label: "5h",
          groupId: "codex",
          groupName: "Codex",
          kind: "five_hour",
          windowMinutes: 300,
          usedPercent: 0,
          remainingPercent: 100,
          resetsAt: new Date(Date.now() + 18_000_000).toISOString(),
          active: false,
          exhausted: false,
          confidence: "live"
        }
      ]
    };

    const activeQuota: ProfileQuotaSnapshot = {
      ...idleQuota,
      hasActiveFiveHourWindow: true,
      windows: [{ ...idleQuota.windows[0], usedPercent: 1, remainingPercent: 99, active: true }]
    };

    // 1. Compact instructions rejected by backend -> auto fallback -> succeeds
    let callCount = 0;
    const executedCalls: string[][] = [];
    let quotaReads = 0;
    const res = await runCodexProfilePrewarm(
      profile,
      {
        id: "p1",
        name: "Test",
        model: "gpt-6-luna",
        reasoningEffort: "low",
        message: "只回复1",
        skipIfActive: true,
        compactSystemPrompt: true
      },
      {
        resolveCodexCli: async () => "C:\\codex.exe",
        readCodexQuota: async () => {
          quotaReads += 1;
          return quotaReads === 1 ? idleQuota : activeQuota;
        },
        executeCli: async (_exe, args) => {
          executedCalls.push(args);
          callCount += 1;
          if (callCount === 1) {
            return { exitCode: 1, stdout: "", stderr: '400 {"detail":"Instructions are not valid"}' };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 14200, cached_input_tokens: 12000, output_tokens: 18 }
            }),
            stderr: ""
          };
        }
      }
    );

    expect(callCount).toBe(2);
    expect(executedCalls[0].some((a) => a.startsWith("model_instructions_file="))).toBe(true);
    expect(executedCalls[1].some((a) => a.startsWith("model_instructions_file="))).toBe(false);
    expect(res.run.outcome).toBe("sent");
    expect(res.run.fallbackToDefaultInstructions).toBe(true);
    expect(res.run.inputTokens).toBe(14200);
    expect(res.run.cachedInputTokens).toBe(12000);
    expect(res.run.afterUsedPercent).toBe(1);

    // 2. Skip when window is already active
    let cliInvoked = false;
    const skipped = await runCodexProfilePrewarm(
      profile,
      {
        id: "p1",
        name: "Test",
        model: "gpt-6-luna",
        reasoningEffort: "low",
        message: "只回复1",
        skipIfActive: true,
        compactSystemPrompt: false
      },
      {
        resolveCodexCli: async () => "C:\\codex.exe",
        readCodexQuota: async () => activeQuota,
        executeCli: async () => {
          cliInvoked = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      }
    );
    expect(cliInvoked).toBe(false);
    expect(skipped.run.outcome).toBe("skipped_active");
  });

  it("cleans temporary Antigravity conversations immediately after prewarm to avoid history clutter", async () => {
    const { profile } = await createProfile({
      name: "AGY Pro",
      engine: "antigravity",
      authMode: "google_account",
      inheritDefaultConfig: false,
      provider: { displayName: "Google Antigravity", model: "gemini-helium-low" }
    });

    const idleAgyQuota: ProfileQuotaSnapshot = {
      profileId: profile.id,
      profileName: profile.name,
      engine: "antigravity",
      authMode: "google_account",
      accountEmail: "pro@gmail.com",
      accountLabel: "pro@gmail.com",
      available: true,
      source: "agy_cli",
      planType: "Google AI Pro",
      ordinaryUsageAllowed: null,
      resetCreditsAvailable: 0,
      supportsFiveHourPrewarm: true,
      hasActiveFiveHourWindow: false,
      observedAt: new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      windows: [
        {
          label: "Gemini 5h",
          groupId: "gemini",
          groupName: "Gemini",
          kind: "five_hour",
          windowMinutes: 300,
          usedPercent: 0,
          remainingPercent: 100,
          resetsAt: new Date(Date.now() + 18_000_000).toISOString(),
          active: false,
          exhausted: false,
          confidence: "live"
        }
      ]
    };

    const calls: string[][] = [];
    const res = await runAntigravityProfilePrewarm(
      profile,
      {
        id: "agy-1",
        name: "AGY Prewarm",
        reasoningEffort: "low",
        message: "只回复1",
        skipIfActive: true,
        antigravityGroups: ["gemini"],
        antigravityModels: { gemini: "gemini-helium-low" },
        autoCleanSession: true
      },
      {
        resolveAgyCli: async () => "C:\\agy.exe",
        readAgyQuota: async () => idleAgyQuota,
        executeCli: async (_exe, args) => {
          calls.push(args);
          if (args[0] === "-p") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                conversation_id: "conv-temp-999",
                status: "SUCCESS",
                response: "1",
                usage: { input_tokens: 8000, cache_read_tokens: 6500, output_tokens: 4 }
              }),
              stderr: ""
            };
          }
          return { exitCode: 0, stdout: "Deleted 1 conversation", stderr: "" };
        }
      }
    );

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(["conversations", "clean", "conv-temp-999", "--yes"]);
    expect(res.runs[0].outcome).toBe("sent");
    expect(res.runs[0].cleanedConversationId).toBe("conv-temp-999");

    // Verify default store state keeps Antigravity prewarm strictly OFF by default
    const state = await loadPrewarmState();
    expect(state.antigravityPrewarmEnabled).toBe(false);
    expect(state.codexPrewarmEnabled).toBe(false);
  });
});
