import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildCodexLaunchSpec,
  inheritDefaultCodexResources,
  isolateCodexConfigForLaunch
} from "../electron/main/codex-config.js";
import {
  detectLegacyCodexProfiles,
  importLegacyCodexProfiles
} from "../electron/main/legacy-import.js";
import { isWindowsCodexGuiExecutable, resolveCodexApp } from "../electron/main/paths.js";
import { createProfile, migrateProfileStorage } from "../electron/main/profile-service.js";
import { listProfiles, updateSettings } from "../electron/main/registry.js";
import { matchesUserDataDir } from "../electron/main/runtime.js";
import { getProfileSecret } from "../electron/main/secrets.js";

describe("Codex Isolation & Legacy Profile Import", () => {
  let tempHome = "";

  beforeEach(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-launcher-test-"));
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

  it("writes isolated config.toml, auth.json, and sets CODEX_ELECTRON_USER_DATA_PATH", async () => {
    const { profile } = await createProfile({
      name: "Su8 Proxy",
      engine: "codex",
      authMode: "third_party_responses",
      inheritDefaultConfig: false,
      provider: {
        displayName: "Su8 Relay",
        baseUrl: "https://relay.example.com/v1",
        model: "gpt-5.2",
        apiKey: "sk-relay-999",
        reasoningEffort: "high"
      }
    });

    expect(profile.name).toBe("cx-Su8 Proxy");
    expect(profile.id).toBe("cx-su8-proxy");

    const toml = await fs.readFile(path.join(profile.paths.profileHome, "config.toml"), "utf8");
    expect(toml).toContain('model_provider = "proxy"');
    expect(toml).toContain('base_url = "https://relay.example.com/v1"');
    expect(toml).toContain('model_reasoning_effort = "high"');

    const secret = await getProfileSecret(profile.id);
    expect(secret).toBe("sk-relay-999");

    const spec = buildCodexLaunchSpec(profile, "C:\\Codex\\Codex.exe", secret);
    expect(spec.env.CODEX_HOME).toBe(profile.paths.profileHome);
    expect(spec.env.CODEX_ELECTRON_USER_DATA_PATH).toBe(profile.paths.userDataDir);
    expect(matchesUserDataDir(`"C:\\Codex\\Codex.exe" --user-data-dir="${profile.paths.userDataDir}"`, profile.paths.userDataDir)).toBe(true);
  });

  it("detects and non-destructively imports existing Codex Profile Manager profiles", async () => {
    const legacyDir = path.join(tempHome, "AppData", "Roaming", "Codex Profile Manager");
    const legacyHome = path.join(tempHome, ".codex-profiles", "james", "codex-home");
    const legacyUserData = path.join(tempHome, "AppData", "Roaming", "Codex Profiles", "james", "user-data");
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.mkdir(legacyHome, { recursive: true });
    await fs.mkdir(legacyUserData, { recursive: true });

    await fs.writeFile(
      path.join(legacyHome, "auth.json"),
      JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-legacy-imported" }),
      "utf8"
    );

    await fs.writeFile(
      path.join(legacyDir, "profiles.json"),
      JSON.stringify({
        schemaVersion: 1,
        profiles: [
          {
            id: "james",
            name: "James Main",
            status: "active",
            paths: {
              codexHome: legacyHome,
              userDataDir: legacyUserData
            },
            provider: {
              type: "third_party_responses",
              displayName: "Proxy",
              baseUrl: "https://api.proxy.test/v1",
              envKeyName: "CODEX_PROFILE_JAMES_API_KEY",
              model: "gpt-5.2"
            },
            auth: { mode: "api_key" }
          }
        ]
      }),
      "utf8"
    );

    const detected = await detectLegacyCodexProfiles();
    expect(detected).toHaveLength(1);
    expect(detected[0].alreadyImported).toBe(false);

    const imported = await importLegacyCodexProfiles(["james"]);
    expect(imported.importedCount).toBe(1);

    const all = await listProfiles();
    expect(
      all.some((p) => p.id === "james" && p.name === "cx-James Main" && p.paths.profileHome === legacyHome)
    ).toBe(true);
    expect(await getProfileSecret("james")).toBe("sk-legacy-imported");

    // Migrate storage to custom target drive folder and verify old directory is cleaned up
    const customDriveRoot = path.join(tempHome, "CustomDriveF", "codex-profiles");
    await updateSettings({ codexStorageRoot: customDriveRoot });
    const migrated = await migrateProfileStorage("james");
    expect(migrated.profile.paths.profileHome).toBe(
      path.join(customDriveRoot, "james", "codex-home")
    );
    expect(migrated.profile.paths.userDataDir).toBe(
      path.join(customDriveRoot, "james", "user-data")
    );
    await expect(
      fs.access(path.join(migrated.profile.paths.profileHome, "auth.json"))
    ).resolves.toBeUndefined();
    await expect(fs.access(legacyHome)).rejects.toThrow();
  });

  it("rejects the ~20KB Codex.exe updater trampoline and prefers sibling ChatGPT.exe", async () => {
    const mockAppDir = path.join(tempHome, "MockCodexApp");
    await fs.mkdir(mockAppDir, { recursive: true });
    const tinyTrampoline = path.join(mockAppDir, "Codex.exe");
    const realGuiExe = path.join(mockAppDir, "ChatGPT.exe");
    await fs.writeFile(tinyTrampoline, Buffer.alloc(20 * 1024, 0x41));
    await fs.writeFile(realGuiExe, Buffer.alloc(300 * 1024, 0x42));

    expect(isWindowsCodexGuiExecutable(tinyTrampoline)).toBe(false);
    expect(isWindowsCodexGuiExecutable(realGuiExe)).toBe(true);

    const resolvedFromStub = resolveCodexApp(tinyTrampoline);
    expect(resolvedFromStub.executablePath).toBe(realGuiExe);

    const resolvedFromDir = resolveCodexApp(mockAppDir);
    expect(resolvedFromDir.executablePath).toBe(realGuiExe);
  });

  it("strips Magpie shared local gateway and catalog from chatgpt_account config on launch while creating a backup", async () => {
    const { profile } = await createProfile({
      name: "James Plus",
      engine: "codex",
      authMode: "chatgpt_account",
      inheritDefaultConfig: false,
      provider: {
        displayName: "OpenAI",
        model: "gpt-5.2",
        reasoningEffort: "medium"
      }
    });

    const configPath = path.join(profile.paths.profileHome, "config.toml");
    const injectedToml = [
      'model = "gpt-6.3-astra"',
      'model_reasoning_effort = "medium"',
      'service_tier = "priority"',
      "# magpie: points at magpie's local gateway; delete this line to disconnect",
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      "# magpie: magpie's model list for Codex; delete this line to disconnect",
      'model_catalog_json = "magpie-desktop-models.json"',
      "[desktop]",
      'followUpQueueMode = "steer"',
      "",
      "[model_providers.magpie]",
      'base_url = "http://127.0.0.1:3425/v1"',
      'wire_api = "responses"',
      ""
    ].join("\r\n");
    await fs.writeFile(configPath, injectedToml, "utf8");

    const res = await isolateCodexConfigForLaunch(profile);
    expect(res.changed).toBe(true);
    expect(res.removedKeys).toEqual(["openai_base_url", "model_catalog_json"]);
    expect(res.detectedGatewayUrl).toBe("http://127.0.0.1:3425/backend-api/codex");
    expect(res.warnings).toEqual([]);
    expect(res.backupPath).toBeTruthy();
    expect(await fs.readFile(res.backupPath!, "utf8")).toBe(injectedToml);

    const updated = await fs.readFile(configPath, "utf8");
    expect(updated).not.toContain("openai_base_url");
    expect(updated).not.toContain("model_catalog_json");
    expect(updated).not.toContain("# magpie: points at magpie's local gateway");
    expect(updated).toContain('model = "gpt-6.3-astra"');
    expect(updated).toContain('service_tier = "priority"');
    expect(updated).toContain("[desktop]");
    expect(updated).toContain("[model_providers.magpie]");
    expect(updated).toContain("\r\n");
  });

  it("preserves shared gateway config with a warning when a namespaced gateway model, custom provider, or unknown loopback URL is active", async () => {
    const { profile } = await createProfile({
      name: "Gateway Aware",
      engine: "codex",
      authMode: "chatgpt_account",
      inheritDefaultConfig: false,
      provider: {
        displayName: "OpenAI",
        model: "gpt-5.2",
        reasoningEffort: "medium"
      }
    });
    const configPath = path.join(profile.paths.profileHome, "config.toml");

    const magpieModelToml = [
      'model = "armor/codex-gpt-6.1-sol"',
      "# magpie: points at magpie's local gateway; delete this line to disconnect",
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      "# magpie: magpie's model list for Codex; delete this line to disconnect",
      'model_catalog_json = "magpie-desktop-models.json"',
      ""
    ].join("\n");
    await fs.writeFile(configPath, magpieModelToml, "utf8");
    const modelRes = await isolateCodexConfigForLaunch(profile);
    expect(modelRes.changed).toBe(false);
    expect(modelRes.warnings).toHaveLength(1);
    expect(await fs.readFile(configPath, "utf8")).toBe(magpieModelToml);

    const customProviderToml = [
      'model_provider = "magpie"',
      'model = "gpt-6.3-astra"',
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      ""
    ].join("\n");
    await fs.writeFile(configPath, customProviderToml, "utf8");
    const providerRes = await isolateCodexConfigForLaunch(profile);
    expect(providerRes.changed).toBe(false);
    expect(providerRes.warnings).toHaveLength(1);
    expect(await fs.readFile(configPath, "utf8")).toBe(customProviderToml);

    const unknownLoopbackToml = [
      'model = "gpt-6.3-astra"',
      'openai_base_url = "http://127.0.0.1:8899/custom"',
      ""
    ].join("\n");
    await fs.writeFile(configPath, unknownLoopbackToml, "utf8");
    const loopbackRes = await isolateCodexConfigForLaunch(profile);
    expect(loopbackRes.changed).toBe(false);
    expect(loopbackRes.warnings).toHaveLength(1);
    expect(await fs.readFile(configPath, "utf8")).toBe(unknownLoopbackToml);
  });

  it("sanitizes inherited default config.toml by removing shared gateway, magpie provider, and source-home marketplaces", async () => {
    const sourceCodexHome = path.join(tempHome, ".codex");
    await fs.mkdir(sourceCodexHome, { recursive: true });
    await fs.writeFile(
      path.join(sourceCodexHome, "config.toml"),
      [
        'model = "armor/codex-gpt-6.1-sol"',
        'model_reasoning_effort = "medium"',
        "# magpie: points at magpie's local gateway; delete this line to disconnect",
        'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
        "# magpie: magpie's model list for Codex; delete this line to disconnect",
        'model_catalog_json = "magpie-desktop-models.json"',
        "",
        "[marketplaces.openai-bundled]",
        'source_type = "local"',
        `source = '\\\\?\\${path.join(sourceCodexHome, ".tmp", "bundled-marketplaces", "openai-bundled")}'`,
        "",
        "[marketplaces.openai-primary-runtime]",
        'source_type = "local"',
        `source = '\\\\?\\${path.join(tempHome, ".cache", "codex-runtimes", "openai-primary-runtime")}'`,
        "",
        "[mcp_servers.solidworks]",
        "enabled = true",
        "",
        "[model_providers.magpie]",
        'base_url = "http://127.0.0.1:3425/v1"',
        ""
      ].join("\n"),
      "utf8"
    );

    const { profile } = await createProfile({
      name: "Inherited Clean",
      engine: "codex",
      authMode: "chatgpt_account",
      inheritDefaultConfig: false,
      provider: {
        displayName: "OpenAI",
        model: "gpt-5.2",
        reasoningEffort: "medium"
      }
    });

    await fs.rm(path.join(profile.paths.profileHome, "config.toml"), { force: true });
    const copied = await inheritDefaultCodexResources(profile, sourceCodexHome);
    expect(copied).toContain("config.toml (sanitized)");

    const inherited = await fs.readFile(path.join(profile.paths.profileHome, "config.toml"), "utf8");
    expect(inherited).not.toContain("openai_base_url");
    expect(inherited).not.toContain("model_catalog_json");
    expect(inherited).not.toContain("armor/codex-gpt-6.1-sol");
    expect(inherited).not.toContain("[model_providers.magpie]");
    expect(inherited).not.toContain("[marketplaces.openai-bundled]");
    expect(inherited).toContain("[marketplaces.openai-primary-runtime]");
    expect(inherited).toContain("[mcp_servers.solidworks]");
  });

  it("strips inherited ambient OpenAI base URL and auth env vars when launching chatgpt_account profiles", async () => {
    const { profile } = await createProfile({
      name: "Clean Env",
      engine: "codex",
      authMode: "chatgpt_account",
      inheritDefaultConfig: false,
      provider: {
        displayName: "OpenAI",
        model: "gpt-5.2",
        reasoningEffort: "medium"
      }
    });

    const saved = {
      OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      OPENAI_API_BASE: process.env.OPENAI_API_BASE,
      CHATGPT_BASE_URL: process.env.CHATGPT_BASE_URL,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      CODEX_API_KEY: process.env.CODEX_API_KEY,
      OPENAI_ORG_ID: process.env.OPENAI_ORG_ID,
      OPENAI_PROJECT_ID: process.env.OPENAI_PROJECT_ID
    };
    process.env.OPENAI_BASE_URL = "http://127.0.0.1:3425/v1";
    process.env.OPENAI_API_BASE = "http://127.0.0.1:3425/v1";
    process.env.CHATGPT_BASE_URL = "http://127.0.0.1:3425/backend-api/codex";
    process.env.OPENAI_API_KEY = "sk-ambient-leak";
    process.env.CODEX_API_KEY = "sk-codex-leak";
    process.env.OPENAI_ORG_ID = "org-leak";
    process.env.OPENAI_PROJECT_ID = "proj-leak";

    try {
      const spec = buildCodexLaunchSpec(profile, "C:\\Codex\\ChatGPT.exe", null);
      expect(spec.env.OPENAI_BASE_URL).toBeUndefined();
      expect(spec.env.OPENAI_API_BASE).toBeUndefined();
      expect(spec.env.CHATGPT_BASE_URL).toBeUndefined();
      expect(spec.env.OPENAI_API_KEY).toBeUndefined();
      expect(spec.env.CODEX_API_KEY).toBeUndefined();
      expect(spec.env.OPENAI_ORG_ID).toBeUndefined();
      expect(spec.env.OPENAI_PROJECT_ID).toBeUndefined();
      expect(spec.env.CODEX_HOME).toBe(profile.paths.profileHome);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
