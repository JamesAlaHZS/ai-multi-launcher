import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectAntigravityAccountIdentity,
  detectCodexAccountIdentity
} from "../electron/main/account-identity.js";
import { APP_NAME } from "../electron/main/paths.js";
import {
  createProfile,
  getProfileSyncInspection,
  listEngineSyncSources,
  syncProfileResources,
  updateProfile
} from "../electron/main/profile-service.js";
import { matchesProfileProcess } from "../electron/main/runtime.js";

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

async function writeCodexAuthIdentity(
  codexHome: string,
  accountId: string,
  email: string,
  name: string
): Promise<void> {
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(
    path.join(codexHome, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        account_id: accountId,
        id_token: makeFakeJwt({ email, name })
      }
    }),
    "utf8"
  );
}

async function writeCodexSession(
  codexHome: string,
  relPath: string,
  sessionId: string,
  creatorAccountId: string
): Promise<void> {
  const full = path.join(codexHome, "sessions", ...relPath.split("/"));
  await fs.mkdir(path.dirname(full), { recursive: true });
  const line0 = JSON.stringify({
    timestamp: "2026-12-16T04:00:00.000Z",
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      creator_account_id: creatorAccountId,
      originator: "Codex Desktop"
    }
  });
  await fs.writeFile(full, `${line0}\n`, "utf8");
}

describe("Sync Isolation, Account Verification & Unified App Naming", () => {
  let tempHome = "";

  beforeEach(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "ai-multi-sync-test-"));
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

  it("uses unified AI Multi Launcher naming and excludes both new and legacy manager processes", async () => {
    expect(APP_NAME).toBe("AI Multi Launcher");

    const { profile } = await createProfile({
      name: "Work",
      engine: "antigravity",
      antigravityVariant: "antigravity_app",
      authMode: "google_account",
      inheritDefaultConfig: false,
      provider: { displayName: "Google Antigravity", model: "gemini-2.5-pro" }
    });

    expect(
      matchesProfileProcess(
        `"C:\\Apps\\AI Multi Launcher.exe" --user-data-dir=${profile.paths.userDataDir}`,
        profile,
        { name: "AI Multi Launcher.exe" }
      )
    ).toBe(false);
    expect(
      matchesProfileProcess(
        `"C:\\Apps\\Antigravity Multi Launcher.exe" --user-data-dir=${profile.paths.userDataDir}`,
        profile,
        { name: "Antigravity Multi Launcher.exe" }
      )
    ).toBe(false);
  });

  it("strictly blocks cross-engine sync in manual sync, profile creation, and auto-sync policy", async () => {
    const { profile: agy } = await createProfile({
      name: "AGY A",
      engine: "antigravity",
      antigravityVariant: "antigravity_app",
      authMode: "google_account",
      inheritDefaultConfig: false,
      provider: { displayName: "Google Antigravity", model: "gemini-2.5-pro" }
    });
    const { profile: codex } = await createProfile({
      name: "Codex A",
      engine: "codex",
      authMode: "chatgpt_account",
      inheritDefaultConfig: false,
      provider: { displayName: "OpenAI", model: "gpt-5.2" }
    });

    await expect(
      syncProfileResources({
        profileId: codex.id,
        syncConfigAndSkills: false,
        syncConversations: true,
        sourceType: "profile",
        sourceProfileId: agy.id
      })
    ).rejects.toThrow(/跨软件同步/);

    await expect(
      syncProfileResources({
        profileId: agy.id,
        syncConfigAndSkills: false,
        syncConversations: true,
        sourceType: "profile",
        sourceProfileId: codex.id
      })
    ).rejects.toThrow(/跨软件同步/);

    await expect(
      createProfile({
        name: "Codex Bad Source",
        engine: "codex",
        authMode: "chatgpt_account",
        inheritDefaultConfig: false,
        syncHistory: {
          enabled: true,
          sources: [{ type: "profile", profileId: agy.id }]
        },
        provider: { displayName: "OpenAI", model: "gpt-5.2" }
      })
    ).rejects.toThrow(/引擎不匹配/);

    await expect(
      updateProfile({
        profileId: agy.id,
        autoSyncConversationsFrom: codex.id,
        provider: { displayName: "Google Antigravity", model: "gemini-2.5-pro" }
      })
    ).rejects.toThrow(/跨软件自动同步/);

    // Sync inspection must strictly isolate engines and never expose cross-engine sources
    const codexInspection = await getProfileSyncInspection(codex.id);
    expect(codexInspection.sources.every((s) => s.engine === "codex")).toBe(true);
    expect(codexInspection.sources.some((s) => s.id === agy.id)).toBe(false);

    const agySources = await listEngineSyncSources("antigravity");
    expect(agySources.every((s) => s.engine === "antigravity")).toBe(true);
    expect(agySources.some((s) => s.id === codex.id)).toBe(false);
  });

  it("blocks cross-account Codex sync by default, filters foreign creator_account_id sessions, and safely merges same-account sessions", async () => {
    const defaultCodex = path.join(tempHome, ".codex");
    await writeCodexAuthIdentity(
      defaultCodex,
      "acc-james-111",
      "james@example.com",
      "James"
    );
    await writeCodexSession(
      defaultCodex,
      "2026/12/16/rollout-2026-12-16T10-00-00-01a27a29-65f5-7353-9337-719c3c309c78.jsonl",
      "01a27a29-65f5-7353-9337-719c3c309c78",
      "acc-james-111"
    );
    await writeCodexSession(
      defaultCodex,
      "2026/12/15/rollout-2026-12-15T10-00-00-01a161a3-93e8-7e81-b797-77b8130b03bf.jsonl",
      "01a161a3-93e8-7e81-b797-77b8130b03bf",
      "acc-yunhui-999"
    );
    await fs.writeFile(
      path.join(defaultCodex, "session_index.jsonl"),
      [
        JSON.stringify({
          id: "01a27a29-65f5-7353-9337-719c3c309c78",
          thread_name: "James Latest Chat",
          updated_at: "2026-12-16T10:00:00Z"
        }),
        JSON.stringify({
          id: "01a161a3-93e8-7e81-b797-77b8130b03bf",
          thread_name: "Yunhui Foreign Chat",
          updated_at: "2026-12-15T10:00:00Z"
        })
      ].join("\n") + "\n",
      "utf8"
    );
    await fs.writeFile(path.join(defaultCodex, "state_5.sqlite"), "source-db-should-not-overwrite", "utf8");

    const { profile: cxJames } = await createProfile({
      name: "james",
      engine: "codex",
      authMode: "chatgpt_account",
      inheritDefaultConfig: false,
      provider: { displayName: "OpenAI", model: "gpt-5.2" }
    });
    const { profile: cxAla } = await createProfile({
      name: "ala",
      engine: "codex",
      authMode: "chatgpt_account",
      inheritDefaultConfig: false,
      provider: { displayName: "OpenAI", model: "gpt-5.2" }
    });

    await writeCodexAuthIdentity(
      cxJames.paths.profileHome,
      "acc-james-111",
      "james@example.com",
      "James"
    );
    await writeCodexAuthIdentity(
      cxAla.paths.profileHome,
      "acc-ala-222",
      "ala@example.com",
      "Ala"
    );

    // Seed a unique session & existing state_5.sqlite on cx-james to verify merge preserves unique sessions
    await writeCodexSession(
      cxJames.paths.profileHome,
      "2026/12/02/rollout-2026-12-02T13-51-01-01a2307b-f4fb-7e82-b458-4c76e0b8b514.jsonl",
      "01a2307b-f4fb-7e82-b458-4c76e0b8b514",
      "acc-james-111"
    );
    await fs.writeFile(
      path.join(cxJames.paths.profileHome, "session_index.jsonl"),
      `${JSON.stringify({
        id: "01a2307b-f4fb-7e82-b458-4c76e0b8b514",
        thread_name: "James Unique Local Chat",
        updated_at: "2026-12-02T13:51:01Z"
      })}\n`,
      "utf8"
    );
    await fs.writeFile(path.join(cxJames.paths.profileHome, "state_5.sqlite"), "old-target-state", "utf8");
    await fs.writeFile(path.join(cxJames.paths.profileHome, "state_5.sqlite-shm"), "stale-shm", "utf8");

    // Verify account detection
    const detected = await detectCodexAccountIdentity(cxJames.paths.profileHome);
    expect(detected.email).toBe("james@example.com");
    expect(detected.accountId).toBe("acc-james-111");

    // Inspection for cx-james should mark default as "same" (allowed) and cx-ala as "mismatch" (blocked)
    const inspection = await getProfileSyncInspection(cxJames.id);
    expect(inspection.targetAccount.email).toBe("james@example.com");
    const defaultSource = inspection.sources.find((s) => s.id === "default");
    const alaSource = inspection.sources.find((s) => s.id === cxAla.id);
    expect(defaultSource?.accountMatch).toBe("same");
    expect(defaultSource?.syncAllowedByDefault).toBe(true);
    expect(alaSource?.accountMatch).toBe("mismatch");
    expect(alaSource?.syncAllowedByDefault).toBe(false);

    // Cross-account sync from default (james) into cx-ala (ala) must be blocked by default
    await expect(
      syncProfileResources({
        profileId: cxAla.id,
        syncConfigAndSkills: false,
        syncConversations: true,
        sourceType: "default"
      })
    ).rejects.toThrow(/跨账号同步/);

    // Same-account sync from default into cx-james must succeed, filter out yunhui's foreign session,
    // keep cx-james's own unique session, back up old state_5.sqlite, and clear stale SQLite caches
    const res = await syncProfileResources({
      profileId: cxJames.id,
      syncConfigAndSkills: false,
      syncConversations: true,
      sourceType: "default",
      syncMode: "merge"
    });
    expect(res.syncedConversations).toBe(1);
    expect(res.skippedForeignConversations).toBe(1);

    await expect(
      fs.access(
        path.join(
          cxJames.paths.profileHome,
          "sessions",
          "2026",
          "12",
          "16",
          "rollout-2026-12-16T10-00-00-01a27a29-65f5-7353-9337-719c3c309c78.jsonl"
        )
      )
    ).resolves.toBeUndefined();
    await expect(
      fs.access(
        path.join(
          cxJames.paths.profileHome,
          "sessions",
          "2026",
          "12",
          "02",
          "rollout-2026-12-02T13-51-01-01a2307b-f4fb-7e82-b458-4c76e0b8b514.jsonl"
        )
      )
    ).resolves.toBeUndefined();
    await expect(
      fs.access(
        path.join(
          cxJames.paths.profileHome,
          "sessions",
          "2026",
          "12",
          "15",
          "rollout-2026-12-15T10-00-00-01a161a3-93e8-7e81-b797-77b8130b03bf.jsonl"
        )
      )
    ).rejects.toThrow();

    const mergedIndex = await fs.readFile(
      path.join(cxJames.paths.profileHome, "session_index.jsonl"),
      "utf8"
    );
    expect(mergedIndex).toContain("James Latest Chat");
    expect(mergedIndex).toContain("James Unique Local Chat");
    expect(mergedIndex).not.toContain("Yunhui Foreign Chat");

    // Old state_5.sqlite backed up, live stale DB + shm cleared for clean local backfill
    await expect(
      fs.access(path.join(cxJames.paths.profileHome, "backups", "state_5.pre-sync.sqlite"))
    ).resolves.toBeUndefined();
    await expect(fs.access(path.join(cxJames.paths.profileHome, "state_5.sqlite"))).rejects.toThrow();
    await expect(
      fs.access(path.join(cxJames.paths.profileHome, "state_5.sqlite-shm"))
    ).rejects.toThrow();
  });

  it("blocks cross-account Antigravity sync by default and detects Google emails from oauth token & app_storage", async () => {
    const defaultGemini = path.join(tempHome, ".gemini");
    const defaultUserData = path.join(tempHome, "AppData", "Roaming", "Antigravity");
    await fs.mkdir(path.join(defaultGemini, "antigravity", "conversations"), { recursive: true });
    await fs.mkdir(defaultUserData, { recursive: true });
    await fs.writeFile(
      path.join(defaultGemini, "antigravity", "conversations", "default-chat.db"),
      "sqlite-default",
      "utf8"
    );
    await fs.writeFile(
      path.join(defaultUserData, "app_storage.json"),
      JSON.stringify({ "agy.onboarding.lastLoginUsername": "owner@gmail.com" }),
      "utf8"
    );

    const { profile: agyOther } = await createProfile({
      name: "Other Google",
      engine: "antigravity",
      antigravityVariant: "antigravity_app",
      authMode: "google_account",
      inheritDefaultConfig: false,
      provider: { displayName: "Google Antigravity", model: "gemini-2.5-pro" }
    });
    await fs.writeFile(
      path.join(agyOther.paths.profileHome, ".gemini", "jetski-standalone-oauth-token"),
      JSON.stringify({ id_token_email: "different@gmail.com", auth_method: "oauth" }),
      "utf8"
    );

    const detectedDefault = await detectAntigravityAccountIdentity(defaultGemini, defaultUserData);
    const detectedOther = await detectAntigravityAccountIdentity(
      path.join(agyOther.paths.profileHome, ".gemini"),
      agyOther.paths.userDataDir
    );
    expect(detectedDefault.email).toBe("owner@gmail.com");
    expect(detectedOther.email).toBe("different@gmail.com");

    // Cross-account manual sync blocked by default
    await expect(
      syncProfileResources({
        profileId: agyOther.id,
        syncConfigAndSkills: false,
        syncConversations: true,
        sourceType: "default"
      })
    ).rejects.toThrow(/跨账号同步/);

    // Cross-account auto-sync policy also rejected
    await expect(
      updateProfile({
        profileId: agyOther.id,
        autoSyncConversationsFrom: "default",
        provider: { displayName: "Google Antigravity", model: "gemini-2.5-pro" }
      })
    ).rejects.toThrow(/跨账号自动同步/);

    // Explicit allowCrossAccount opt-in succeeds
    const forced = await syncProfileResources({
      profileId: agyOther.id,
      syncConfigAndSkills: false,
      syncConversations: true,
      sourceType: "default",
      allowCrossAccount: true
    });
    expect(forced.syncedConversations).toBe(1);
  });
});
