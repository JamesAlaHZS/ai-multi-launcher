import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAgyUsageJson } from "../electron/main/antigravity-quota.js";
import {
  clearObservedCodexResetsCache,
  isCodexFiveHourWindowActive,
  readCodexModelsCatalog,
  readCodexProfileQuota
} from "../electron/main/codex-quota.js";
import {
  buildCodexPrewarmArgs,
  defaultCliExecutor,
  runAntigravityProfilePrewarm,
  runCodexProfilePrewarm
} from "../electron/main/prewarm-runner.js";
import {
  buildWindowsAutoPrewarmTaskXml,
  decodeWindowsConsoleOutput,
  isWithinActiveHours,
  syncEngineAutoPrewarmSchedule
} from "../electron/main/prewarm-scheduler.js";
import { loadPrewarmState } from "../electron/main/prewarm-store.js";
import { createProfile } from "../electron/main/profile-service.js";
import { runEngineAutoPrewarmSweep } from "../electron/main/quota-prewarm-service.js";
import type { ProfileQuotaSnapshot } from "../src/shared/types.js";

describe("Quota Guard & Automatic 5h Keep-Alive", () => {
  let tempHome = "";

  beforeEach(async () => {
    clearObservedCodexResetsCache();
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

  it("distinguishes idle drifting resetsAt from freshly locked 0% windows and active windows", () => {
    const nowMs = Date.UTC(2026, 11, 25, 10, 0, 0);
    const nowSec = Math.floor(nowMs / 1000);

    // Idle: 0% used and resetsAt === now + 5h placeholder (no prior fixed observation)
    expect(
      isCodexFiveHourWindowActive(
        { usedPercent: 0, windowMinutes: 300, resetsAtEpochSec: nowSec + 18_000 },
        nowMs
      )
    ).toBe(false);

    // Freshly activated 0% window (only 5s elapsed) whose resetsAt stayed locked across 2 reads -> ACTIVE!
    expect(
      isCodexFiveHourWindowActive(
        {
          usedPercent: 0,
          windowMinutes: 300,
          resetsAtEpochSec: nowSec + 17_995,
          previousObserved: { resetsAtEpochSec: nowSec + 17_995, observedAtMs: nowMs - 5_000 }
        },
        nowMs
      )
    ).toBe(true);

    // Active: 0% used (tiny prewarm) after 30s elapsed (remaining < 18000 - 15)
    expect(
      isCodexFiveHourWindowActive(
        { usedPercent: 0, windowMinutes: 300, resetsAtEpochSec: nowSec + 17_970 },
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

  it("defaultCliExecutor closes stdin immediately (stdio ignore) so CLI tools reading stdin never hang", async () => {
    const start = Date.now();
    // Node script that waits for stdin EOF before printing DONE — would hang forever if stdin stayed piped open!
    const res = await defaultCliExecutor(
      process.execPath,
      ["-e", "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log('EOF_OK:'+d.length));"],
      { env: process.env, cwd: tempHome, timeoutMs: 5_000 }
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe("EOF_OK:0");
    expect(Date.now() - start).toBeLessThan(3_000);
  });

  it("ignores trailing limit_id='premium' (primary=null) and reads the real limit_id='codex' 300m window", async () => {
    const { profile } = await createProfile({
      name: "Plus Account",
      engine: "codex",
      authMode: "chatgpt_account",
      appPath: "C:\\Mock\\ChatGPT.exe",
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
    expect(quota.windows[0].remainingPercent).toBe(58);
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
        }
      ]
    });

    const parsed = parseAgyUsageJson(json, nowMs);
    expect(parsed.planType).toBe("Google AI Pro");
    expect(parsed.windows).toHaveLength(2);
    expect(parsed.windows[0].remainingPercent).toBe(82);
    expect(parsed.windows[0].active).toBe(true);
    expect(parsed.windows[1].remainingPercent).toBe(100);
    expect(parsed.windows[1].active).toBe(false);
  });

  it("builds periodic Windows Task Scheduler XML and evaluates active hours correctly", () => {
    const xml = buildWindowsAutoPrewarmTaskXml({
      config: { engine: "codex", intervalMinutes: 15, wakeToRun: true },
      command: "F:\\CODEX-MULTI\\AI Multi Launcher\\AI Multi Launcher.exe",
      args: ["--run-auto-prewarm=codex"],
      now: new Date(2026, 11, 25, 8, 0, 0),
      userId: "DESKTOP\\Alice"
    });

    expect(xml).toContain("<Interval>PT15M</Interval>");
    expect(xml).toContain("<WakeToRun>true</WakeToRun>");
    expect(xml).toContain("<RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>");
    expect(xml).toContain("<UserId>DESKTOP\\Alice</UserId>");
    expect(xml).toContain("--run-auto-prewarm=codex");

    expect(
      isWithinActiveHours(
        { activeHoursEnabled: true, activeStartTime: "07:00", activeEndTime: "23:00" },
        new Date(2026, 11, 25, 12, 0, 0)
      )
    ).toBe(true);
    expect(
      isWithinActiveHours(
        { activeHoursEnabled: true, activeStartTime: "07:00", activeEndTime: "23:00" },
        new Date(2026, 11, 25, 3, 0, 0)
      )
    ).toBe(false);
  });

  it("decodes GBK Windows schtasks errors cleanly and handles UAC elevation + in-app fallback", async () => {
    // GBK bytes for "错误: 拒绝访问。"
    const gbkAccessDenied = Buffer.from([
      0xb4, 0xed, 0xce, 0xf3, 0x3a, 0x20, 0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca, 0xa1, 0xa3
    ]);
    const decoded = decodeWindowsConsoleOutput(gbkAccessDenied);
    expect(decoded).toBe("错误: 拒绝访问。");
    expect(decoded).not.toContain("\uFFFD");

    const baseCfg = (await loadPrewarmState()).autoPrewarm.codex;
    const enabledCfg = { ...baseCfg, enabled: true };

    // Case 1: direct schtasks hits Access Denied (split-token admin) -> UAC RunAs succeeds
    let elevatedCalled = 0;
    const okRes = await syncEngineAutoPrewarmSchedule(enabledCfg, {
      runDirect: async () => ({ exitCode: 1, stdout: "", stderr: decoded }),
      runElevated: async () => {
        elevatedCalled += 1;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
    });
    expect(elevatedCalled).toBe(1);
    expect(okRes.schedulerState).toBe("scheduled");
    expect(okRes.schedulerMessage).toContain("Windows 后台计划任务已生效");

    // Case 2: user declines UAC prompt -> clean fallback to in_app_only without garbled error
    const declinedRes = await syncEngineAutoPrewarmSchedule(enabledCfg, {
      runDirect: async () => ({ exitCode: 1, stdout: "", stderr: decoded }),
      runElevated: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "The operation was canceled by the user. (1223)"
      })
    });
    expect(declinedRes.schedulerState).toBe("in_app_only");
    expect(declinedRes.schedulerMessage).toContain("应用内自动巡检");
    expect(declinedRes.schedulerMessage).not.toContain("\uFFFD");
  });

  it("auto-sweep activates ONLY stalled 5h accounts and skips active, weekly-exhausted, and Free accounts", async () => {
    const { profile: stalledProf } = await createProfile({
      name: "James",
      engine: "codex",
      authMode: "chatgpt_account",
      appPath: "C:\\Mock\\ChatGPT.exe",
      inheritDefaultConfig: false,
      provider: { displayName: "OpenAI", model: "gpt-6-luna" }
    });
    const { profile: activeProf } = await createProfile({
      name: "AY",
      engine: "codex",
      authMode: "chatgpt_account",
      appPath: "C:\\Mock\\ChatGPT.exe",
      inheritDefaultConfig: false,
      provider: { displayName: "OpenAI", model: "gpt-6-luna" }
    });
    const { profile: freeProf } = await createProfile({
      name: "Work",
      engine: "codex",
      authMode: "chatgpt_account",
      appPath: "C:\\Mock\\ChatGPT.exe",
      inheritDefaultConfig: false,
      provider: { displayName: "OpenAI", model: "gpt-6-luna" }
    });

    const mkQuota = (
      p: typeof stalledProf,
      opts: { fiveHour: boolean; active: boolean; weeklyRem: number }
    ): ProfileQuotaSnapshot => ({
      profileId: p.id,
      profileName: p.name,
      engine: "codex",
      authMode: "chatgpt_account",
      accountEmail: `${p.id}@example.com`,
      accountLabel: `${p.id}@example.com`,
      available: true,
      source: "codex_app_server",
      planType: opts.fiveHour ? "plus" : "free",
      ordinaryUsageAllowed: true,
      resetCreditsAvailable: 0,
      supportsFiveHourPrewarm: opts.fiveHour,
      hasActiveFiveHourWindow: opts.active,
      observedAt: new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      windows: opts.fiveHour
        ? [
            {
              label: "5h",
              groupId: "codex",
              groupName: "Codex",
              kind: "five_hour",
              windowMinutes: 300,
              usedPercent: opts.active ? 20 : 0,
              remainingPercent: opts.active ? 80 : 100,
              resetsAt: new Date(Date.now() + 18_000_000).toISOString(),
              active: opts.active,
              exhausted: false,
              confidence: "live"
            },
            {
              label: "Weekly",
              groupId: "codex",
              groupName: "Codex",
              kind: "weekly",
              windowMinutes: 10080,
              usedPercent: 100 - opts.weeklyRem,
              remainingPercent: opts.weeklyRem,
              resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
              active: true,
              exhausted: opts.weeklyRem <= 0,
              confidence: "live"
            }
          ]
        : [
            {
              label: "30d",
              groupId: "codex",
              groupName: "Codex",
              kind: "other",
              windowMinutes: 43200,
              usedPercent: 0,
              remainingPercent: 100,
              resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
              active: false,
              exhausted: false,
              confidence: "live"
            }
          ]
    });

    const invokedHomes: string[] = [];
    const res = await runEngineAutoPrewarmSweep("codex", {
      ignoreEnabledFlag: true,
      ignoreActiveHours: true,
      deps: {
        sleep: async () => undefined,
        resolveCodexCli: async () => "C:\\codex.exe",
        readCodexQuota: async (p) => {
          if (p.id === stalledProf.id) return mkQuota(p, { fiveHour: true, active: false, weeklyRem: 40 });
          if (p.id === activeProf.id) return mkQuota(p, { fiveHour: true, active: true, weeklyRem: 55 });
          return mkQuota(p, { fiveHour: false, active: false, weeklyRem: 100 });
        },
        executeCli: async (_exe, _args, opts) => {
          invokedHomes.push(String(opts.env.CODEX_HOME));
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 14265, cached_input_tokens: 11648, output_tokens: 5 }
            }),
            stderr: ""
          };
        }
      }
    });

    expect(invokedHomes).toEqual([stalledProf.paths.profileHome]);
    expect(res.runs).toHaveLength(1);
    expect(res.runs[0].outcome).toBe("sent");
    expect(res.runs[0].profileId).toBe(stalledProf.id);
    // Verified freshly anchored quota is marked active immediately
    const updatedStalledQuota = res.quotas.find((q) => q.profileId === stalledProf.id);
    expect(updatedStalledQuota?.hasActiveFiveHourWindow).toBe(true);

    // Compact prompt fallback & Antigravity auto-clean still verified
    const argsWithCompact = buildCodexPrewarmArgs({
      model: "gpt-6-luna",
      reasoningEffort: "low",
      message: "只回复1",
      cwd: tempHome,
      compactInstructionsFile: path.join(tempHome, "tiny.md")
    });
    expect(argsWithCompact).toContain("--ephemeral");
    expect(argsWithCompact.some((a) => a.startsWith("model_instructions_file="))).toBe(true);

    let fallbackCalls = 0;
    const fbRes = await runCodexProfilePrewarm(
      stalledProf,
      {
        id: "auto-codex",
        name: "Auto",
        model: "gpt-6-luna",
        reasoningEffort: "low",
        message: "只回复1",
        skipIfActive: true,
        compactSystemPrompt: true
      },
      {
        sleep: async () => undefined,
        resolveCodexCli: async () => "C:\\codex.exe",
        readCodexQuota: async () => mkQuota(stalledProf, { fiveHour: true, active: false, weeklyRem: 40 }),
        executeCli: async () => {
          fallbackCalls += 1;
          if (fallbackCalls === 1) {
            return { exitCode: 1, stdout: "", stderr: '400 {"detail":"Instructions are not valid"}' };
          }
          return { exitCode: 0, stdout: "{}", stderr: "" };
        }
      }
    );
    expect(fallbackCalls).toBe(2);
    expect(fbRes.run.outcome).toBe("sent");
    expect(fbRes.run.fallbackToDefaultInstructions).toBe(true);
  });

  it("cleans temporary Antigravity conversations immediately and defaults Antigravity auto-prewarm to OFF", async () => {
    const { profile } = await createProfile({
      name: "AGY Pro",
      engine: "antigravity",
      authMode: "google_account",
      appPath: "C:\\Mock\\Antigravity.exe",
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
        id: "auto-antigravity",
        name: "Auto AGY",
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

    const state = await loadPrewarmState();
    expect(state.autoPrewarm.antigravity.enabled).toBe(false);
    expect(state.antigravityPrewarmEnabled).toBe(false);
  });
});
